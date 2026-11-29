//! The stored files of an upload collection's `deleteByID` (collections/operations/deleteByID.ts,
//! FUSED_WRITES.md section 13 "Upload collections"): upstream's `collectStoredFiles` of the
//! document it deletes and, with versions, `collectVersionFiles` of its versions
//! (uploads/fileVersioning/storedFiles.ts and cleanup.ts, without `fileOperations`), computed on
//! the stored documents inside the fused write. JS schedules their cleanup after the commit
//! (`scheduleUnreferencedFileCleanup`, which upstream runs after the delete and whose deferred
//! cleanup removes the files after the commit). Without versions, a document whose files upstream's
//! `deleteAssociatedFiles` removes before the delete (no original, not even a legacy one) bails, as
//! does one on which `collectStoredFiles` throws.

use payload_mongo_driver::mongodb::bson::{RawBsonRef, RawDocument};
use serde_json::{Value as Json, json};

/// `uf: { u: [before, after], l, v }` of a deleteByID request: the stored file's relative URL
/// around its encoded filename (`generateFilePathOrURL({ relative: true })`), whether
/// `withLegacyUploadFileData` gives a legacy file its original (`l`: neither `disableLocalStorage`
/// nor `adapter`) and whether the collection has versions (`v`: their files count too, and
/// `deleteAssociatedFiles` removes nothing).
pub struct UploadFiles {
  pub before: String,
  pub after: String,
  pub legacy: bool,
  pub versions: bool,
}

/// `collectVersionFiles` reads the versions in pages of this size; a parent with a full page
/// bails (its pages could split ties of the sort).
pub const VERSION_PAGE: usize = 100;

pub fn decode(request: &RawDocument) -> Result<Option<UploadFiles>, String> {
  let Ok(files) = request.get_document("uf") else {
    return Ok(None);
  };
  let parts = files.get_array("u").map_err(|_| "byID:uf")?;
  let mut parts = parts.into_iter().map(|part| part.ok().and_then(|part| part.as_str()).map(str::to_string));
  let (Some(Some(before)), Some(Some(after)), None) = (parts.next(), parts.next(), parts.next()) else {
    return Err("byID:uf".to_string());
  };
  Ok(Some(UploadFiles {
    before,
    after,
    legacy: files.get_bool("l").map_err(|_| "byID:uf")?,
    versions: files.get_bool("v").map_err(|_| "byID:uf")?,
  }))
}

/// The `StoredFileList` of `doc` (a stored document or a version's `version`) as JSON values
/// (`{ key, roles }`), or the bail. `is_deleted`: the document deleteByID deletes (without versions
/// `deleteAssociatedFiles` may remove its files before the delete).
pub fn stored_files(doc: &RawDocument, files: &UploadFiles, is_deleted: bool) -> Result<Vec<Json>, String> {
  let bail = |reason: &str| format!("!upload:delete:{reason}");
  let get = |key: &str| doc.get(key).map_err(|_| bail("bson"));
  let original = get("original")?;
  // `withLegacyUploadFileData`: a stored original with any value keeps the document as it is
  let has_stored_original = match original {
    Some(RawBsonRef::Document(values)) => {
      let mut any = false;
      for entry in values {
        let (_, value) = entry.map_err(|_| bail("bson"))?;
        any |= !matches!(value, RawBsonRef::Null | RawBsonRef::Undefined);
      }
      any
    }
    _ => false,
  };
  // the original the documents' file references read (a legacy one: the document's own file)
  let mut legacy = None;
  if !has_stored_original && files.legacy {
    if let (Some(RawBsonRef::String(filename)), Some(RawBsonRef::String(url)), Some(filesize), Some(RawBsonRef::String(_))) =
      (get("filename")?, get("url")?, get("filesize")?, get("mimeType")?)
    {
      if is_number(filesize) && !filename.is_empty() && url == relative_url(files, filename) && is_storage_key(filename) {
        legacy = Some(filename);
      }
    }
  }
  // `deleteAssociatedFiles` returns early only with versions or a truthy `stored.original`
  if is_deleted && !files.versions && legacy.is_none() && !original.is_some_and(is_truthy) {
    return Err(bail("files"));
  }
  if let Some(value) = original.filter(|_| legacy.is_none()) {
    if !matches!(value, RawBsonRef::Document(_) | RawBsonRef::Array(_)) && is_object_like(value) {
      return Err(bail("original"));
    }
  }
  let mut list: Vec<(String, Vec<Json>)> = Vec::new();
  let original_filename = match (legacy, original) {
    (Some(filename), _) => Some(filename),
    (None, Some(RawBsonRef::Document(original))) => match original.get("filename").map_err(|_| bail("bson"))? {
      Some(RawBsonRef::String(filename)) => Some(filename),
      _ => None,
    },
    _ => None,
  };
  // older uploads without an original have not been identified as Payload-managed
  if original_filename.is_none() {
    return Ok(Vec::new());
  }
  let mut add = |filename: Option<&str>, url: Option<RawBsonRef<'_>>, role: Json| -> Result<(), String> {
    let Some(filename) = filename else {
      return Ok(());
    };
    // `representation.url !== generateFilePathOrURL(...)`, `null` for an empty filename
    let matches = match url {
      Some(RawBsonRef::String(url)) => !filename.is_empty() && url == relative_url(files, filename),
      Some(RawBsonRef::Null) => filename.is_empty(),
      _ => false,
    };
    if !matches {
      return Ok(());
    }
    if role.get("type") == Some(&json!("size")) {
      let size_key = role.get("sizeKey").and_then(Json::as_str).unwrap_or_default();
      if size_key.is_empty() || size_key.contains('/') {
        return Err(bail("sizeKey"));
      }
    }
    if !is_storage_key(filename) {
      return Err(bail("key"));
    }
    match list.iter_mut().find(|(key, _)| key == filename) {
      Some((_, roles)) => {
        if !roles.contains(&role) {
          roles.push(role);
        }
      }
      None => list.push((filename.to_string(), vec![role])),
    }
    Ok(())
  };
  // the document's own file
  let filename = match get("filename")? {
    Some(RawBsonRef::String(filename)) => Some(filename),
    _ => None,
  };
  add(filename, get("url")?, json!({ "type": "default" }))?;
  match legacy {
    // the legacy original is the document's own file (`url` equal by construction)
    Some(filename) => add(Some(filename), get("url")?, json!({ "type": "original" }))?,
    None => {
      if let Some((filename, url)) = representation(original)? {
        add(filename, url, json!({ "type": "original" }))?;
      }
    }
  }
  if let Some(RawBsonRef::Document(variants)) = get("variants")? {
    for entry in variants {
      let (size_key, value) = entry.map_err(|_| bail("bson"))?;
      if !size_key.is_empty() && size_key.bytes().all(|b| b.is_ascii_digit()) {
        // `Object.entries` lists integer-like keys first
        return Err(bail("sizeKey"));
      }
      if let Some((filename, url)) = representation(Some(value))? {
        add(filename, url, json!({ "type": "size", "sizeKey": size_key }))?;
      }
    }
  }
  Ok(list.into_iter().map(|(key, roles)| json!({ "key": key, "roles": roles })).collect())
}

/// `{ filename, url }` of a stored file representation (a plain object).
type Representation<'a> = Option<(Option<&'a str>, Option<RawBsonRef<'a>>)>;

fn representation<'a>(value: Option<RawBsonRef<'a>>) -> Result<Representation<'a>, String> {
  match value {
    Some(RawBsonRef::Document(fields)) => {
      let bson = |_| "!upload:delete:bson".to_string();
      let filename = match fields.get("filename").map_err(bson)? {
        Some(RawBsonRef::String(filename)) => Some(filename),
        _ => None,
      };
      Ok(Some((filename, fields.get("url").map_err(bson)?)))
    }
    _ => Ok(None),
  }
}

fn relative_url(files: &UploadFiles, filename: &str) -> String {
  format!("{}{}{}", files.before, encode_uri_component(filename), files.after)
}

fn is_number(value: RawBsonRef<'_>) -> bool {
  matches!(value, RawBsonRef::Double(_) | RawBsonRef::Int32(_) | RawBsonRef::Int64(_))
}

/// A BSON value db-mongodb's read transform leaves as an object other than a plain document.
fn is_object_like(value: RawBsonRef<'_>) -> bool {
  !matches!(
    value,
    RawBsonRef::Null
      | RawBsonRef::Undefined
      | RawBsonRef::Boolean(_)
      | RawBsonRef::Double(_)
      | RawBsonRef::Int32(_)
      | RawBsonRef::Int64(_)
      | RawBsonRef::String(_)
  )
}

/// JS truthiness of a stored value (objects are truthy).
fn is_truthy(value: RawBsonRef<'_>) -> bool {
  match value {
    RawBsonRef::Null | RawBsonRef::Undefined => false,
    RawBsonRef::Boolean(b) => b,
    RawBsonRef::Double(n) => n != 0.0 && !n.is_nan(),
    RawBsonRef::Int32(n) => n != 0,
    RawBsonRef::Int64(n) => n != 0,
    RawBsonRef::String(s) => !s.is_empty(),
    _ => true,
  }
}

/// `normalizeStorageKey` does not throw (uploads/fileVersioning/naming.ts).
fn is_storage_key(key: &str) -> bool {
  !key.is_empty()
    && !key.starts_with('/')
    && !key.contains('\\')
    && !key.contains('\0')
    && key.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

/// JS `encodeURIComponent` of a well-formed string.
fn encode_uri_component(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  for byte in text.bytes() {
    if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
      out.push(byte as char);
    } else {
      out.push_str(&format!("%{byte:02X}"));
    }
  }
  out
}
