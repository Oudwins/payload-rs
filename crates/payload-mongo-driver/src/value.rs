//! The documents a lean mongoose read hands to `transform`, as Rust values.
//!
//! The Node driver decodes BSON with js-bson (`promoteValues`, `promoteLongs`, no `promoteBuffers`,
//! no `bsonRegExp`, no `useBigInt64`): int32 / double / int64 within +-2^53 become numbers, strings,
//! booleans, null, arrays and plain objects (keys assigned in BSON order: a repeated key keeps its
//! first position and takes the last value), ObjectId / Date become class instances, everything
//! else (Decimal128, Binary, Long beyond 2^53, RegExp, Timestamp, Code, DBRef, MinKey, ...) another
//! object. [`V`] keeps exactly the distinctions the read transform and the JSON materialization
//! need; values the lane cannot carry through `JSON.parse` are [`V::Opaque`] and make the call fall
//! back to the mongoose lane.
//!
//! Decoding is lazy: nested documents and arrays stay borrowed BSON ([`V::RawDoc`] /
//! [`V::RawArr`]) until the transform visits them ([`V::materialize`]); subtrees it never visits
//! (rich text, json fields, ...) are transcoded to JSON directly. Strings are borrowed.
//!
//! Documents are read from their bytes by [`Elements`] (the checks of the `bson` crate's raw
//! iteration, without building its per-element values and errors).

use std::borrow::Cow;

use mongodb::bson::RawDocument;

/// Why a call left the driver lane (it is re-run on the mongoose lane, which produces upstream's
/// result or error).
#[derive(Debug)]
pub struct Bail(pub &'static str);

pub type LaneResult<T> = Result<T, Bail>;

#[derive(Clone, Debug)]
pub enum V<'a> {
  /// An own property whose value is `undefined`.
  Undefined,
  Null,
  Bool(bool),
  /// int32 and double values (JS numbers).
  Num(f64),
  /// int64 within +-2^53 (js-bson promotes it to a number).
  Int(i64),
  Str(Cow<'a, str>),
  Arr(Vec<V<'a>>),
  Obj(Obj<'a>),
  ObjectId([u8; 12]),
  /// Milliseconds since the epoch (BSON datetime).
  Date(i64),
  /// Any value JSON cannot carry (an object for `typeof` / truthiness).
  Opaque(&'static str),
  /// A document not decoded yet (a plain object).
  RawDoc(&'a RawDocument),
  /// An array not decoded yet (its bytes: a document whose keys are the indexes).
  RawArr(&'a RawDocument),
}

/// A plain JS object with string keys in insertion order (integer-like keys are ordered by V8
/// itself, identically for objects js-bson builds and for objects `JSON.parse` builds).
#[derive(Clone, Debug, Default)]
pub struct Obj<'a>(pub Vec<(Cow<'a, str>, V<'a>)>);

/// `a === b` for object keys: short keys (most field names) compared inline.
#[inline]
fn same_key(a: &str, b: &str) -> bool {
  let (a, b) = (a.as_bytes(), b.as_bytes());
  a.len() == b.len() && if a.len() <= 16 { a.iter().zip(b).all(|(x, y)| x == y) } else { a == b }
}

impl<'a> Obj<'a> {
  pub fn get(&self, key: &str) -> Option<&V<'a>> {
    self.0.iter().find(|(k, _)| same_key(k, key)).map(|(_, v)| v)
  }

  pub fn get_mut(&mut self, key: &str) -> Option<&mut V<'a>> {
    self.0.iter_mut().find(|(k, _)| same_key(k, key)).map(|(_, v)| v)
  }

  pub fn has(&self, key: &str) -> bool {
    self.0.iter().any(|(k, _)| same_key(k, key))
  }

  /// `o[key] = value` on a plain object: an existing key keeps its position.
  pub fn set(&mut self, key: &'a str, value: V<'a>) {
    match self.get_mut(key) {
      Some(slot) => *slot = value,
      None => self.0.push((Cow::Borrowed(key), value)),
    }
  }

  /// `delete o[key]`.
  pub fn delete(&mut self, key: &str) {
    if let Some(index) = self.0.iter().position(|(k, _)| same_key(k, key)) {
      self.0.remove(index);
    }
  }
}

impl<'a> V<'a> {
  /// JS truthiness.
  pub fn truthy(&self) -> bool {
    match self {
      V::Undefined | V::Null => false,
      V::Bool(b) => *b,
      V::Num(n) => !(*n == 0.0 || n.is_nan()),
      V::Int(i) => *i != 0,
      V::Str(s) => !s.is_empty(),
      V::Arr(_)
      | V::Obj(_)
      | V::ObjectId(_)
      | V::Date(_)
      | V::Opaque(_)
      | V::RawDoc(_)
      | V::RawArr(_) => true,
    }
  }

  /// `typeof v === 'object'` (null included).
  pub fn is_object_type(&self) -> bool {
    matches!(
      self,
      V::Null | V::Arr(_) | V::Obj(_) | V::ObjectId(_) | V::Date(_) | V::Opaque(_) | V::RawDoc(_) | V::RawArr(_)
    )
  }

  /// A plain object (decoded or not).
  pub fn is_plain_object(&self) -> bool {
    matches!(self, V::Obj(_) | V::RawDoc(_))
  }

  /// `Array.isArray(v)`.
  pub fn is_array(&self) -> bool {
    matches!(self, V::Arr(_) | V::RawArr(_))
  }

  /// Decodes a raw document / array one level (its children stay raw).
  pub fn materialize(&mut self) -> LaneResult<()> {
    match self {
      V::RawDoc(doc) => *self = V::Obj(decode_document(doc)?),
      V::RawArr(array) => *self = V::Arr(decode_array(array)?),
      _ => {}
    }
    Ok(())
  }

  /// The plain object, decoded.
  pub fn obj_mut(&mut self) -> LaneResult<Option<&mut Obj<'a>>> {
    self.materialize()?;
    Ok(match self {
      V::Obj(obj) => Some(obj),
      _ => None,
    })
  }

  /// The array, decoded.
  pub fn arr_mut(&mut self) -> LaneResult<Option<&mut Vec<V<'a>>>> {
    self.materialize()?;
    Ok(match self {
      V::Arr(items) => Some(items),
      _ => None,
    })
  }

  pub fn as_str(&self) -> Option<&str> {
    match self {
      V::Str(s) => Some(s),
      _ => None,
    }
  }
}

/// js-bson's `promoteLongs` range.
const MAX_PROMOTED_LONG: i64 = 1 << 53;

/// Keys a lane document must not have: `__proto__` (js-bson defines it specially, `JSON.parse`
/// creates an own property) and `$ref` (js-bson turns `{ $ref, $id }` documents into DBRefs).
pub fn is_unsupported_key(key: &str) -> bool {
  key == "__proto__" || key == "$ref"
}

/// One level of `doc`: scalars decoded, nested documents / arrays raw.
pub fn decode_document(doc: &RawDocument) -> LaneResult<Obj<'_>> {
  let mut obj = Obj(Vec::new());
  // a repeated key is rare: the linear search only runs when the key's bucket was seen
  let mut seen = [0u64; 4];
  for entry in Elements::of(doc) {
    let (key, value) = entry?;
    if is_unsupported_key(key) {
      return Err(Bail("unsupported key"));
    }
    let bucket = key_bucket(key);
    let (word, bit) = (bucket >> 6, 1u64 << (bucket & 63));
    if seen[word] & bit != 0 {
      obj.set(key, value);
    } else {
      seen[word] |= bit;
      obj.0.push((Cow::Borrowed(key), value));
    }
  }
  Ok(obj)
}

/// One of 256 buckets of `key` (an FxHash of its bytes).
fn key_bucket(key: &str) -> usize {
  let mut hash = 0u64;
  for &byte in key.as_bytes() {
    hash = (hash.rotate_left(5) ^ byte as u64).wrapping_mul(0x517c_c1b7_2722_0a95);
  }
  (hash >> 56) as usize
}

pub fn decode_array(array: &RawDocument) -> LaneResult<Vec<V<'_>>> {
  let mut out = Vec::new();
  for entry in Elements::of(array) {
    out.push(entry?.1);
  }
  Ok(out)
}

const MALFORMED: Bail = Bail("malformed bson");

/// The elements (key, value) of a document or array, read from its bytes with the checks of the
/// `bson` crate's raw iteration: element types, lengths within the document, null-terminated
/// keys and strings, UTF-8 keys and strings, booleans 0 / 1, nested documents' lengths and
/// terminators. A malformed element ends the iteration with a bail.
pub struct Elements<'a> {
  bytes: &'a [u8],
  at: usize,
}

impl<'a> Elements<'a> {
  /// The elements of `doc` (its length prefix and terminator were checked by `RawDocument`).
  pub fn of(doc: &'a RawDocument) -> Self {
    Elements { bytes: doc.as_bytes(), at: 4 }
  }

  /// The end of the elements (the document's terminator).
  fn end(&self) -> usize {
    self.bytes.len() - 1
  }

  fn fixed<const N: usize>(&self, at: usize) -> LaneResult<[u8; N]> {
    match self.bytes.get(at..at + N) {
      Some(bytes) if at + N <= self.end() => Ok(bytes.try_into().expect("N bytes")),
      _ => Err(MALFORMED),
    }
  }

  fn i32_at(&self, at: usize) -> LaneResult<i32> {
    Ok(i32::from_le_bytes(self.fixed::<4>(at)?))
  }

  /// A null-terminated string at `at` and the position after its terminator.
  fn cstring(&self, at: usize) -> LaneResult<(&'a str, usize)> {
    let bytes = self.bytes;
    let len = bytes[at..self.end()].iter().position(|&b| b == 0).ok_or(MALFORMED)?;
    let text = std::str::from_utf8(&bytes[at..at + len]).map_err(|_| MALFORMED)?;
    Ok((text, at + len + 1))
  }

  /// A length-prefixed string at `at` and its size.
  fn string(&self, at: usize) -> LaneResult<(&'a str, usize)> {
    let len = self.i32_at(at)?;
    if len < 1 {
      return Err(MALFORMED);
    }
    let stop = at + 4 + len as usize;
    if stop > self.end() || self.bytes[stop - 1] != 0 {
      return Err(MALFORMED);
    }
    let text = std::str::from_utf8(&self.bytes[at + 4..stop - 1]).map_err(|_| MALFORMED)?;
    Ok((text, 4 + len as usize))
  }

  /// An embedded document (or array) at `at` and its size.
  fn document(&self, at: usize) -> LaneResult<(&'a RawDocument, usize)> {
    let len = self.i32_at(at)?;
    if len < 5 || at + len as usize > self.end() {
      return Err(MALFORMED);
    }
    let doc = RawDocument::from_bytes(&self.bytes[at..at + len as usize]).map_err(|_| MALFORMED)?;
    Ok((doc, len as usize))
  }

  /// The value of type `kind` at `at` and its size.
  fn value(&self, kind: u8, at: usize) -> LaneResult<(V<'a>, usize)> {
    Ok(match kind {
      0x01 => (V::Num(f64::from_le_bytes(self.fixed::<8>(at)?)), 8),
      0x02 => {
        let (text, size) = self.string(at)?;
        (V::Str(Cow::Borrowed(text)), size)
      }
      0x03 => {
        let (doc, size) = self.document(at)?;
        (V::RawDoc(doc), size)
      }
      0x04 => {
        let (array, size) = self.document(at)?;
        (V::RawArr(array), size)
      }
      0x05 => {
        let len = self.i32_at(at)?;
        if len < 0 || at + 5 + len as usize > self.end() {
          return Err(MALFORMED);
        }
        // the old binary subtype repeats the length of its data
        if self.bytes[at + 4] == 0x02 && (len < 4 || self.i32_at(at + 5)? as i64 + 4 != len as i64) {
          return Err(MALFORMED);
        }
        (V::Opaque("binary"), 5 + len as usize)
      }
      0x06 => (V::Opaque("undefined"), 0),
      0x07 => (V::ObjectId(self.fixed::<12>(at)?), 12),
      0x08 => match self.fixed::<1>(at)? {
        [0] => (V::Bool(false), 1),
        [1] => (V::Bool(true), 1),
        _ => return Err(MALFORMED),
      },
      0x09 => (V::Date(i64::from_le_bytes(self.fixed::<8>(at)?)), 8),
      0x0A => (V::Null, 0),
      0x0B => {
        let (_, options_at) = self.cstring(at)?;
        let (_, stop) = self.cstring(options_at)?;
        (V::Opaque("regexp"), stop - at)
      }
      0x0C => {
        let (_, size) = self.string(at)?;
        self.fixed::<12>(at + size)?;
        (V::Opaque("dbpointer"), size + 12)
      }
      0x0D => (V::Opaque("code"), self.string(at)?.1),
      0x0E => (V::Opaque("symbol"), self.string(at)?.1),
      0x0F => {
        let len = self.i32_at(at)?;
        if len < 14 || at + len as usize > self.end() {
          return Err(MALFORMED);
        }
        let (_, code_size) = self.string(at + 4)?;
        let (_, scope_size) = self.document(at + 4 + code_size)?;
        if 4 + code_size + scope_size != len as usize {
          return Err(MALFORMED);
        }
        (V::Opaque("code"), len as usize)
      }
      0x10 => (V::Num(i32::from_le_bytes(self.fixed::<4>(at)?) as f64), 4),
      0x11 => {
        self.fixed::<8>(at)?;
        (V::Opaque("timestamp"), 8)
      }
      0x12 => {
        let n = i64::from_le_bytes(self.fixed::<8>(at)?);
        (if (-MAX_PROMOTED_LONG..=MAX_PROMOTED_LONG).contains(&n) { V::Int(n) } else { V::Opaque("long") }, 8)
      }
      0x13 => {
        self.fixed::<16>(at)?;
        (V::Opaque("decimal128"), 16)
      }
      0x7F | 0xFF => (V::Opaque("minmaxkey"), 0),
      _ => return Err(MALFORMED),
    })
  }

  fn element(&mut self) -> LaneResult<(&'a str, V<'a>)> {
    let kind = self.bytes[self.at];
    let (key, at) = self.cstring(self.at + 1)?;
    let (value, size) = self.value(kind, at)?;
    self.at = at + size;
    Ok((key, value))
  }
}

impl<'a> Iterator for Elements<'a> {
  type Item = LaneResult<(&'a str, V<'a>)>;

  fn next(&mut self) -> Option<Self::Item> {
    if self.at >= self.end() {
      return None;
    }
    let element = self.element();
    if element.is_err() {
      self.at = self.end();
    }
    Some(element)
  }
}

pub fn object_id_hex(bytes: &[u8; 12]) -> String {
  const HEX: &[u8; 16] = b"0123456789abcdef";
  let mut out = String::with_capacity(24);
  for byte in bytes {
    out.push(HEX[(byte >> 4) as usize] as char);
    out.push(HEX[(byte & 15) as usize] as char);
  }
  out
}

/// `new Date(ms).toISOString()`, or `None` where V8 throws `RangeError: Invalid time value`.
pub fn date_iso(ms: i64) -> Option<String> {
  const MAX_TIME: i64 = 8_640_000_000_000_000;
  if !(-MAX_TIME..=MAX_TIME).contains(&ms) {
    return None;
  }
  let days = ms.div_euclid(86_400_000);
  let ms_of_day = ms.rem_euclid(86_400_000);
  let (year, month, day) = civil_from_days(days);
  let hour = ms_of_day / 3_600_000;
  let minute = ms_of_day / 60_000 % 60;
  let second = ms_of_day / 1000 % 60;
  let millis = ms_of_day % 1000;
  let mut out = String::with_capacity(27);
  if (0..=9999).contains(&year) {
    push_number(&mut out, year as u64, 4);
  } else {
    out.push(if year < 0 { '-' } else { '+' });
    push_number(&mut out, year.unsigned_abs(), 6);
  }
  out.push('-');
  push_number(&mut out, month as u64, 2);
  out.push('-');
  push_number(&mut out, day as u64, 2);
  out.push('T');
  push_number(&mut out, hour as u64, 2);
  out.push(':');
  push_number(&mut out, minute as u64, 2);
  out.push(':');
  push_number(&mut out, second as u64, 2);
  out.push('.');
  push_number(&mut out, millis as u64, 3);
  out.push('Z');
  Some(out)
}

/// `value` in decimal, zero-padded to `width`.
fn push_number(out: &mut String, value: u64, width: usize) {
  let mut buffer = itoa::Buffer::new();
  let text = buffer.format(value);
  for _ in text.len()..width {
    out.push('0');
  }
  out.push_str(text);
}

/// Howard Hinnant's `civil_from_days` (proleptic Gregorian calendar, like ECMAScript).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
  let z = days + 719_468;
  let era = z.div_euclid(146_097);
  let doe = z.rem_euclid(146_097);
  let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
  let y = yoe + era * 400;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let d = doy - (153 * mp + 2) / 5 + 1;
  let m = if mp < 10 { mp + 3 } else { mp - 9 };
  (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn iso_dates_match_v8() {
    assert_eq!(date_iso(0).unwrap(), "1970-01-01T00:00:00.000Z");
    assert_eq!(date_iso(1_700_000_000_123).unwrap(), "2023-11-14T22:13:20.123Z");
    assert_eq!(date_iso(-1).unwrap(), "1969-12-31T23:59:59.999Z");
    assert_eq!(date_iso(-62_198_755_200_000).unwrap(), "-000001-01-01T00:00:00.000Z");
    assert_eq!(date_iso(253_402_300_800_000).unwrap(), "+010000-01-01T00:00:00.000Z");
    assert_eq!(date_iso(8_640_000_000_000_000).unwrap(), "+275760-09-13T00:00:00.000Z");
    assert!(date_iso(8_640_000_000_000_001).is_none());
  }

  /// `doc` read fully (nested documents and arrays included) as text, by the `bson` crate's raw
  /// iteration or by [`Elements`]; `None` when it reports malformed BSON.
  fn walk_bson(doc: &RawDocument) -> Option<String> {
    use mongodb::bson::RawBsonRef as R;
    let mut out = String::new();
    for entry in doc.iter() {
      let (key, value) = entry.ok()?;
      out.push_str(&format!("{key}="));
      match value {
        R::Document(d) => out.push_str(&format!("{{{}}}", walk_bson(d)?)),
        R::Array(a) => out.push_str(&format!("[{}]", walk_bson(RawDocument::from_bytes(a.as_bytes()).ok()?)?)),
        R::Double(n) => out.push_str(&format!("n{n:?}")),
        R::Int32(n) => out.push_str(&format!("n{:?}", n as f64)),
        R::Int64(n) if (-MAX_PROMOTED_LONG..=MAX_PROMOTED_LONG).contains(&n) => out.push_str(&format!("i{n}")),
        R::String(s) => out.push_str(&format!("s{s:?}")),
        R::Boolean(b) => out.push_str(&format!("b{b}")),
        R::Null => out.push_str("null"),
        R::ObjectId(id) => out.push_str(&format!("o{}", id.to_hex())),
        R::DateTime(d) => out.push_str(&format!("d{}", d.timestamp_millis())),
        _ => out.push_str("opaque"),
      }
      out.push(';');
    }
    Some(out)
  }

  fn walk_elements(doc: &RawDocument) -> Option<String> {
    let mut out = String::new();
    for entry in Elements::of(doc) {
      let (key, value) = entry.ok()?;
      out.push_str(&format!("{key}="));
      match value {
        V::RawDoc(d) => out.push_str(&format!("{{{}}}", walk_elements(d)?)),
        V::RawArr(a) => out.push_str(&format!("[{}]", walk_elements(a)?)),
        V::Num(n) => out.push_str(&format!("n{n:?}")),
        V::Int(n) => out.push_str(&format!("i{n}")),
        V::Str(s) => out.push_str(&format!("s{s:?}")),
        V::Bool(b) => out.push_str(&format!("b{b}")),
        V::Null => out.push_str("null"),
        V::ObjectId(bytes) => out.push_str(&format!("o{}", object_id_hex(&bytes))),
        V::Date(ms) => out.push_str(&format!("d{ms}")),
        V::Opaque(_) => out.push_str("opaque"),
        V::Undefined | V::Arr(_) | V::Obj(_) => unreachable!("not decoded"),
      }
      out.push(';');
    }
    Some(out)
  }

  fn sample() -> mongodb::bson::RawDocumentBuf {
    use mongodb::bson::{Binary, DateTime, Decimal128, JavaScriptCodeWithScope, Regex, Timestamp, doc, oid::ObjectId, spec::BinarySubtype};
    let doc = doc! {
      "d": 1.5, "s": "héllo", "e": "", "o": { "a": [1, "x", null, { "b": true }], "c": false },
      "bin": Binary { subtype: BinarySubtype::Generic, bytes: vec![1, 2, 3] },
      "u": mongodb::bson::Bson::Undefined, "id": ObjectId::from_bytes([7; 12]), "dt": DateTime::from_millis(-5),
      "n": null, "re": Regex { pattern: "a.b".into(), options: "i".into() },
      "code": mongodb::bson::Bson::JavaScriptCode("f()".into()),
      "scope": JavaScriptCodeWithScope { code: "g()".into(), scope: doc! { "x": 1 } },
      "i": 42_i32, "ts": Timestamp { time: 1, increment: 2 }, "l": 9_007_199_254_740_992_i64,
      "big": 9_007_199_254_740_993_i64, "dec": Decimal128::from_bytes([0; 16]),
      "min": mongodb::bson::Bson::MinKey, "max": mongodb::bson::Bson::MaxKey,
    };
    mongodb::bson::RawDocumentBuf::from_document(&doc).unwrap()
  }

  #[test]
  fn elements_read_like_the_bson_crate() {
    let raw = sample();
    let expected = walk_bson(&raw).unwrap();
    assert_eq!(walk_elements(&raw).unwrap(), expected);
    assert!(expected.contains("s=s\"héllo\";") && expected.contains("big=opaque;"));
  }

  /// Every single-byte corruption of a document: where the `bson` crate reports malformed BSON,
  /// [`Elements`] does too (it may be stricter, never more lenient), and where both read it, they
  /// read the same values.
  #[test]
  fn elements_reject_what_the_bson_crate_rejects() {
    let bytes = sample().into_bytes();
    for at in 4..bytes.len() - 1 {
      for value in [0u8, 1, 2, 5, 0x7f, 0x80, 0xff, bytes[at].wrapping_add(1), bytes[at].wrapping_sub(1)] {
        let mut corrupt = bytes.clone();
        corrupt[at] = value;
        let Ok(doc) = RawDocument::from_bytes(&corrupt) else { continue };
        let (bson, elements) = (walk_bson(doc), walk_elements(doc));
        match (&bson, &elements) {
          (None, Some(_)) => panic!("lenient at byte {at} = {value:#x}: {elements:?}"),
          (Some(a), Some(b)) => assert_eq!(a, b, "byte {at} = {value:#x}"),
          _ => {}
        }
      }
    }
  }

  #[test]
  fn repeated_keys_keep_the_first_position() {
    let mut bytes = mongodb::bson::rawdoc! { "a": 1, "b": 2 }.into_bytes();
    // rename `b` to `a`
    let at = bytes.iter().rposition(|&b| b == b'b').unwrap();
    bytes[at] = b'a';
    let doc = decode_document(RawDocument::from_bytes(&bytes).unwrap()).unwrap();
    assert_eq!(doc.0.len(), 1);
    assert!(matches!(doc.get("a"), Some(V::Num(n)) if *n == 2.0));
  }
}
