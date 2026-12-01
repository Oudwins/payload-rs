//! The GraphQL byte lane's response writer (FUSE_CONTRACT.md section 13): a fused read's result
//! written as the body graphql-http sends for it, `JSON.stringify` of graphql-js's execution
//! result, for selections whose every field graphql-js completes without user code (default
//! resolvers, Payload's own renaming and group resolvers, built-in scalars, Payload's `JSON` and
//! `DateTime` scalars, enums). Anything graphql-js would report as an error (a non-null field
//! without a value, a value a scalar cannot serialize) is a bail: the request then runs on
//! graphql-js.
//!
//! The plan (`"gql"` in the request) is built once per document by @payloadcms/graphql
//! (`utilities/byteLane.ts`):
//!
//! ```jsonc
//! { "p": "{\"data\":{\"Posts\":", "s": "}}", "t": <type> }
//! // <type>:  ["!", <type>] | ["[", <type>] | "String" | "Int" | "Float" | "Boolean" | "ID"
//! //          | "JSON" | "DateTime" | ["enum", [value, name, ...]] | ["obj", [<entry>, ...]]
//! // <entry>: ["c", "\"key\":", "<value JSON>"]          a constant (`__typename`)
//! //          ["f", "\"key\":", "<source key>", <type>]  `source[key]` (default / renaming resolver)
//! //          ["g", "\"key\":", "<source key>", <type>]  `{ ...source[key], _id }` (group / named tab)
//! ```

use payload_engine::js::{JsVal, num_to_js_string, write_json_string};

use crate::backend::{Bail, FuseResult};
use crate::write::write;

/// Deeper values bail (graphql-js has no limit, the exact path serves them).
const MAX_DEPTH: usize = 400;

pub struct Plan {
  prefix: String,
  suffix: String,
  root: Ty,
}

enum Ty {
  NonNull(Box<Ty>),
  List(Box<Ty>),
  String,
  Int,
  Float,
  Boolean,
  Id,
  Json,
  DateTime,
  /// `(value, name)` pairs of a `GraphQLEnumType` whose values are strings
  Enum(Vec<(String, String)>),
  Object(Vec<Entry>),
}

enum Entry {
  Const { key: String, value: String },
  Field { key: String, source: String, ty: Ty, group: bool },
}

fn bad() -> Bail {
  Bail::new("request:gql")
}

/// The plan of a request's `"gql"` value (`None` when absent).
pub fn decode(value: &JsVal) -> FuseResult<Option<Plan>> {
  if matches!(value, JsVal::Undefined | JsVal::Null) {
    return Ok(None);
  }
  let text = |key: &str| value.get(key).as_str().map(str::to_string).ok_or_else(bad);
  Ok(Some(Plan { prefix: text("p")?, suffix: text("s")?, root: decode_ty(value.get("t"), 0)? }))
}

fn decode_ty(value: &JsVal, depth: usize) -> FuseResult<Ty> {
  if depth > MAX_DEPTH {
    return Err(bad());
  }
  if let Some(name) = value.as_str() {
    return Ok(match name {
      "String" => Ty::String,
      "Int" => Ty::Int,
      "Float" => Ty::Float,
      "Boolean" => Ty::Boolean,
      "ID" => Ty::Id,
      "JSON" => Ty::Json,
      "DateTime" => Ty::DateTime,
      _ => return Err(bad()),
    });
  }
  let parts = value.as_arr().ok_or_else(bad)?;
  let (Some(kind), Some(of)) = (parts.first().and_then(JsVal::as_str), parts.get(1)) else { return Err(bad()) };
  Ok(match kind {
    "!" => Ty::NonNull(Box::new(decode_ty(of, depth + 1)?)),
    "[" => Ty::List(Box::new(decode_ty(of, depth + 1)?)),
    "enum" => {
      let items = of.as_arr().ok_or_else(bad)?;
      if items.len() % 2 != 0 {
        return Err(bad());
      }
      let text = |item: &JsVal| item.as_str().map(str::to_string).ok_or_else(bad);
      Ty::Enum(items.chunks(2).map(|pair| Ok((text(&pair[0])?, text(&pair[1])?))).collect::<FuseResult<_>>()?)
    }
    "obj" => Ty::Object(of.as_arr().ok_or_else(bad)?.iter().map(|entry| decode_entry(entry, depth + 1)).collect::<FuseResult<_>>()?),
    _ => return Err(bad()),
  })
}

fn decode_entry(value: &JsVal, depth: usize) -> FuseResult<Entry> {
  let parts = value.as_arr().ok_or_else(bad)?;
  let text = |index: usize| parts.get(index).and_then(JsVal::as_str).map(str::to_string).ok_or_else(bad);
  Ok(match text(0)?.as_str() {
    "c" => Entry::Const { key: text(1)?, value: text(2)? },
    kind @ ("f" | "g") => Entry::Field {
      key: text(1)?,
      source: text(2)?,
      ty: decode_ty(parts.get(3).ok_or_else(bad)?, depth)?,
      group: kind == "g",
    },
    _ => return Err(bad()),
  })
}

/// The response body: the plan's prefix, the root field's value completed like graphql-js, the
/// suffix. Canonical number and string formatting (`JSON.stringify`).
pub fn write_response(plan: &Plan, value: &JsVal) -> FuseResult<String> {
  let mut out = String::with_capacity(256 + plan.prefix.len() + plan.suffix.len());
  out.push_str(&plan.prefix);
  complete(&plan.root, value, &mut out, 0)?;
  out.push_str(&plan.suffix);
  Ok(out)
}

/// graphql-js `completeValue` of `value` (`undefined` for a missing key).
fn complete(ty: &Ty, value: &JsVal, out: &mut String, depth: usize) -> FuseResult<()> {
  if depth > MAX_DEPTH {
    return Err(Bail::new("graphql:deep"));
  }
  if let Ty::NonNull(inner) = ty {
    if matches!(value, JsVal::Undefined | JsVal::Null) {
      return Err(Bail::new("graphql:non-null"));
    }
    return complete(inner, value, out, depth + 1);
  }
  if matches!(value, JsVal::Undefined | JsVal::Null) {
    out.push_str("null");
    return Ok(());
  }
  if is_special(value) {
    // a date, ObjectId, bigint, raw leaf: graphql-js would see a class instance
    return Err(Bail::new("graphql:typed"));
  }
  match ty {
    Ty::NonNull(_) => unreachable!(),
    Ty::List(item) => {
      let items = value.as_arr().ok_or_else(|| Bail::new("graphql:list"))?;
      out.push('[');
      for (index, entry) in items.iter().enumerate() {
        if index > 0 {
          out.push(',');
        }
        complete(item, entry, out, depth + 1)?;
      }
      out.push(']');
    }
    Ty::Object(entries) => {
      if value.as_obj().is_none() {
        return Err(Bail::new("graphql:object"));
      }
      write_object(entries, value, out, depth)?;
    }
    Ty::String => match value {
      JsVal::Str(s) => write_json_string(s, out),
      JsVal::Bool(b) => out.push_str(if *b { "\"true\"" } else { "\"false\"" }),
      JsVal::Num(n) if n.is_finite() => {
        out.push('"');
        out.push_str(&num_to_js_string(*n));
        out.push('"');
      }
      _ => return Err(Bail::new("graphql:String")),
    },
    Ty::Int => match value {
      JsVal::Num(n) if n.fract() == 0.0 && *n >= -2_147_483_648.0 && *n <= 2_147_483_647.0 => write(value, out, 0)?,
      JsVal::Bool(b) => out.push(if *b { '1' } else { '0' }),
      _ => return Err(Bail::new("graphql:Int")),
    },
    Ty::Float => match value {
      JsVal::Num(n) if n.is_finite() => write(value, out, 0)?,
      JsVal::Bool(b) => out.push(if *b { '1' } else { '0' }),
      _ => return Err(Bail::new("graphql:Float")),
    },
    Ty::Boolean => match value {
      JsVal::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
      JsVal::Num(n) if n.is_finite() => out.push_str(if *n != 0.0 { "true" } else { "false" }),
      _ => return Err(Bail::new("graphql:Boolean")),
    },
    Ty::Id => match value {
      JsVal::Str(s) => write_json_string(s, out),
      JsVal::Num(n) if n.is_finite() && n.fract() == 0.0 => {
        out.push('"');
        out.push_str(&num_to_js_string(*n));
        out.push('"');
      }
      _ => return Err(Bail::new("graphql:ID")),
    },
    // `serialize` is the identity: `JSON.stringify` of the value
    Ty::Json => write(value, out, depth)?,
    Ty::DateTime => match value.as_str() {
      Some(text) if is_iso_date_time(text) => write_json_string(text, out),
      _ => return Err(Bail::new("graphql:DateTime")),
    },
    Ty::Enum(values) => {
      let text = value.as_str().ok_or_else(|| Bail::new("graphql:enum"))?;
      let (_, name) = values.iter().find(|(enum_value, _)| enum_value == text).ok_or_else(|| Bail::new("graphql:enum"))?;
      write_json_string(name, out);
    }
  }
  Ok(())
}

fn write_object(entries: &[Entry], source: &JsVal, out: &mut String, depth: usize) -> FuseResult<()> {
  out.push('{');
  for (index, entry) in entries.iter().enumerate() {
    if index > 0 {
      out.push(',');
    }
    match entry {
      Entry::Const { key, value } => {
        out.push_str(key);
        out.push_str(value);
      }
      Entry::Field { key, source: name, ty, group } => {
        out.push_str(key);
        let value = source.get(name);
        if *group {
          // `{ ...source[name], _id: source._id ?? source.id }`: an object whatever the value; the
          // group's fields read own keys of the value when it is a plain object (the plan has no
          // `_id` field and no integer-like key)
          if is_special(value) {
            return Err(Bail::new("graphql:typed"));
          }
          let Ty::Object(group_entries) = ty else { return Err(Bail::new("graphql:group")) };
          let spread = if value.as_obj().is_some() { value } else { &EMPTY };
          write_object(group_entries, spread, out, depth + 1)?;
        } else {
          complete(ty, value, out, depth + 1)?;
        }
      }
    }
  }
  out.push('}');
  Ok(())
}

static EMPTY: JsVal = JsVal::Undefined;

/// A value written by the core as something other than plain JSON data.
fn is_special(value: &JsVal) -> bool {
  matches!(value, JsVal::Fn(_))
    || (matches!(value, JsVal::Obj(props) if props.is_empty())
      && (value.typed().is_some() || value.bson().is_some() || value.as_host_object().is_some() || crate::write::is_raw_leaf(value)))
}

/// `DateTime.serialize` of a string (graphql-scalars: `validateDateTime`, then `new Date(value)`,
/// which `JSON.stringify` writes as its `toISOString()`) gives the string back exactly when it is
/// `YYYY-MM-DDTHH:MM:SS.sssZ` with a valid date and time; other forms bail.
fn is_iso_date_time(text: &str) -> bool {
  let b = text.as_bytes();
  if b.len() != 24 {
    return false;
  }
  let digits = |range: std::ops::Range<usize>| -> Option<u32> {
    b[range].iter().try_fold(0u32, |acc, c| c.is_ascii_digit().then(|| acc * 10 + u32::from(c - b'0')))
  };
  let separators = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':'), (19, b'.'), (23, b'Z')];
  if separators.iter().any(|(at, c)| b[*at] != *c) {
    return false;
  }
  let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second), Some(_)) =
    (digits(0..4), digits(5..7), digits(8..10), digits(11..13), digits(14..16), digits(17..19), digits(20..23))
  else {
    return false;
  };
  let is_leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
  let days = match month {
    1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
    4 | 6 | 9 | 11 => 30,
    2 if is_leap => 29,
    2 => 28,
    _ => return false,
  };
  (1..=days).contains(&day) && hour < 24 && minute < 60 && second < 60
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn iso_date_times() {
    assert!(is_iso_date_time("2024-02-29T23:59:59.999Z"));
    assert!(is_iso_date_time("0000-01-01T00:00:00.000Z"));
    assert!(!is_iso_date_time("2023-02-29T00:00:00.000Z"));
    assert!(!is_iso_date_time("2024-01-01T00:00:60.000Z"));
    assert!(!is_iso_date_time("2024-01-01T00:00:00Z"));
    assert!(!is_iso_date_time("2024-01-01T00:00:00.000+00:00"));
    assert!(!is_iso_date_time("2024-13-01T00:00:00.000Z"));
    assert!(!is_iso_date_time("2024-01-01t00:00:00.000Z"));
  }
}
