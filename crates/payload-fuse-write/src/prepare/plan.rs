//! The write plan (FUSED_WRITES.md section 12.1), decoded from the JSON
//! `packages/engine-rs/src/fuse-write/writePlan.ts` builds.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use indexmap::IndexMap;
use serde_json::Value as Json;

use payload_core_validate::Validator;
use payload_engine::js::{JsVal, Obj as JsObj};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
  Array,
  Blocks,
  Checkbox,
  /// A `code` field: a String path with the `code` validator, otherwise like text.
  Code,
  Collapsible,
  Date,
  Email,
  Group,
  Json,
  Number,
  Radio,
  Relationship,
  RichText,
  Row,
  Select,
  /// One tab of a `tabs` field (`{ ...tab, type: 'tab' }`), named or not.
  Tab,
  Tabs,
  Text,
  Textarea,
  /// A `ui` field: presentational (`fieldAffectsData` is false).
  Ui,
}

impl Kind {
  fn parse(s: &str) -> Option<Kind> {
    Some(match s {
      "array" => Kind::Array,
      "blocks" => Kind::Blocks,
      "checkbox" => Kind::Checkbox,
      "code" => Kind::Code,
      "collapsible" => Kind::Collapsible,
      "date" => Kind::Date,
      "email" => Kind::Email,
      "group" => Kind::Group,
      "json" => Kind::Json,
      "number" => Kind::Number,
      "radio" => Kind::Radio,
      "relationship" => Kind::Relationship,
      "richText" => Kind::RichText,
      "row" => Kind::Row,
      "select" => Kind::Select,
      "tab" => Kind::Tab,
      "tabs" => Kind::Tabs,
      "text" => Kind::Text,
      "textarea" => Kind::Textarea,
      "ui" => Kind::Ui,
      _ => return None,
    })
  }

  /// `field.type` as upstream writes it.
  pub fn name(self) -> &'static str {
    match self {
      Kind::Array => "array",
      Kind::Blocks => "blocks",
      Kind::Checkbox => "checkbox",
      Kind::Code => "code",
      Kind::Collapsible => "collapsible",
      Kind::Date => "date",
      Kind::Email => "email",
      Kind::Group => "group",
      Kind::Json => "json",
      Kind::Number => "number",
      Kind::Radio => "radio",
      Kind::Relationship => "relationship",
      Kind::RichText => "richText",
      Kind::Row => "row",
      Kind::Select => "select",
      Kind::Tab => "tab",
      Kind::Tabs => "tabs",
      Kind::Text => "text",
      Kind::Textarea => "textarea",
      Kind::Ui => "ui",
    }
  }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Authorship {
  CreatedBy,
  UpdatedBy,
}

impl Authorship {
  pub fn key(self) -> &'static str {
    match self {
      Authorship::CreatedBy => "createdBy",
      Authorship::UpdatedBy => "updatedBy",
    }
  }
}

/// Payload's own field hooks (`payloadOwnFunctions` kinds).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OwnHook {
  RowIdBeforeChange,
  AuthorshipBeforeValidate(Authorship),
  AuthorshipBeforeChange(Authorship),
  /// A `slug` field's `generateSlug` (`custom`: the field has its own `slugify`).
  SlugBeforeChange { custom: bool },
  /// An upload collection's `url` / `original.url` hook (`generateFilePathOrURL`, relative;
  /// `original`: the `original` group's, which reads `original.filename`).
  UploadUrlBeforeChange { original: bool },
  /// An auth collection's `email` hook: `if (value) return value.toLowerCase().trim()`.
  AuthEmailBeforeChange,
}

impl OwnHook {
  fn parse(s: &str) -> Option<OwnHook> {
    Some(match s {
      "rowIdBeforeChange" => OwnHook::RowIdBeforeChange,
      "slugBeforeChange" => OwnHook::SlugBeforeChange { custom: false },
      "slugBeforeChange:custom" => OwnHook::SlugBeforeChange { custom: true },
      "uploadURLBeforeChange" => OwnHook::UploadUrlBeforeChange { original: false },
      "uploadURLBeforeChange:original" => OwnHook::UploadUrlBeforeChange { original: true },
      "authEmailBeforeChange" => OwnHook::AuthEmailBeforeChange,
      "authorshipBeforeValidate:createdBy" => OwnHook::AuthorshipBeforeValidate(Authorship::CreatedBy),
      "authorshipBeforeValidate:updatedBy" => OwnHook::AuthorshipBeforeValidate(Authorship::UpdatedBy),
      "authorshipBeforeChange:createdBy" => OwnHook::AuthorshipBeforeChange(Authorship::CreatedBy),
      "authorshipBeforeChange:updatedBy" => OwnHook::AuthorshipBeforeChange(Authorship::UpdatedBy),
      _ => return None,
    })
  }
}

/// A field hook of the write path: Payload's own or a compiled user function.
#[derive(Clone, Debug)]
pub enum Hook {
  Own(OwnHook),
  User(UserFn),
}

#[derive(Clone, Debug)]
pub enum DefaultValue {
  None,
  Static(JsVal),
  /// The registry's `rowIdDefaultValue`: `new ObjectId().toHexString()`.
  RowId,
  /// Payload's own function default the prepare does not evaluate (the auth `sessions` rows'
  /// `createdAt`, `new Date()`): reaching it bails.
  Unported,
}

#[derive(Clone, Debug)]
pub enum Validate {
  /// No `field.validate` (upstream validates nothing).
  None,
  /// A `() => true` stub.
  True,
  /// The default validator with the field properties it reads (`{ ...field, ...options }`).
  Default(Validator, JsVal),
  /// A compiled user function (FN_COMPILE_CONTRACT.md), evaluated in Rust.
  User(UserFn),
  /// An upload collection's `filename` validator (`validateUploadFilename`).
  UploadFilename,
}

/// A user function of the write path compiled by the function compiler (writePlan.ts
/// `userFunctionPlan`): its `FnId` and what it reads of the argument object upstream builds
/// (`validate`'s options, a hook's args).
#[derive(Clone, Debug)]
pub struct UserFn {
  pub id: payload_fn_ir::FnId,
  /// The keys of the argument object the function reads (its `argKeys`), the operation-derived
  /// ones; `None`: it takes no such argument.
  pub keys: Option<Vec<Arc<str>>>,
  /// The keys it reads that come from the field config (`{ ...field }`), as snapshots taken when
  /// the plan was built (`undefined` for keys the field does not have).
  pub props: Vec<(Arc<str>, payload_fn_ir::Value)>,
}

impl UserFn {
  pub fn decode(json: &Json) -> Result<UserFn, String> {
    let id = json.get("fn").and_then(Json::as_u64).ok_or_else(|| bad("fn"))? as payload_fn_ir::FnId;
    let keys = match json.get("keys") {
      None | Some(Json::Null) => None,
      Some(Json::Array(keys)) => {
        Some(keys.iter().map(|k| k.as_str().map(Arc::from).ok_or_else(|| bad("fn.keys"))).collect::<Result<_, _>>()?)
      }
      Some(_) => return Err(bad("fn.keys")),
    };
    let props = match json.get("props") {
      None => Vec::new(),
      Some(Json::Array(entries)) => entries
        .iter()
        .map(|entry| match entry.as_array().map(Vec::as_slice) {
          Some([Json::String(key), value]) => payload_fn_ir::lanes::from_typed(&JsVal::from_json(value))
            .map(|value| (Arc::from(key.as_str()), value))
            .ok_or_else(|| bad("fn.props")),
          _ => Err(bad("fn.props")),
        })
        .collect::<Result<_, _>>()?,
      Some(_) => return Err(bad("fn.props")),
    };
    Ok(UserFn { id, keys, props })
  }
}

/// `field.label` for `getTranslatedLabel`.
#[derive(Clone, Debug)]
pub enum Label {
  Absent,
  False,
  Str(String),
  Map(JsVal),
  /// A function label: an error on the field bails.
  Function,
}

#[derive(Clone, Debug)]
pub enum RelationTo {
  None,
  One(String),
  Many(Vec<String>),
}

/// A lexical node validation of richtext-lexical's own features.
#[derive(Clone, Debug)]
pub enum NodeValidation {
  /// `headingValidation({ enabledHeadingSizes })`: the allowed tags, in order.
  Heading(Vec<String>),
  List,
  ListItem,
  /// `node.relationTo` among the enabled collections.
  Relationship(Vec<String>),
  /// The enabled collections, and those whose upload fields need form state (a node bails).
  Upload(Vec<String>, Vec<String>),
}

/// A lexical editor whose features add no hooks (writePlan.ts `lexicalPlan`).
#[derive(Debug)]
pub struct Lexical {
  /// The editor hooks do their node bookkeeping (`req.context.internal.richText`).
  pub maps: bool,
  /// Node types whose validations are all ported.
  pub node_validations: HashMap<String, Vec<NodeValidation>>,
  /// Other node types with validations (a document holding one bails).
  pub validated: Vec<String>,
}

#[derive(Debug)]
pub struct Field {
  pub kind: Kind,
  pub name: Option<String>,
  pub required: bool,
  pub has_many: bool,
  pub relation_to: RelationTo,
  pub default: DefaultValue,
  pub before_validate: Vec<Hook>,
  pub before_change: Vec<Hook>,
  /// `field.access.create` / `.update` is set (a function): its index in the request's
  /// `fieldAccess` (the results of the call's operation, decided by the dispatch); only read
  /// without `overrideAccess`.
  pub access: Option<usize>,
  pub validate: Validate,
  pub label: Label,
  pub fields: Vec<Field>,
  /// A `tabs` field's tabs, each a `Kind::Tab` field (a named tab has its `name`).
  pub tabs: Vec<Field>,
  pub lexical: Option<Lexical>,
  /// `field.localized` (sanitization keeps it only with localization).
  pub localized: bool,
  pub blocks: Vec<Block>,
  /// `field.unique` (a named field).
  pub unique: bool,
  /// A relationship's `filterOptions` is a function (`validateFilterOptions` calls it for a
  /// truthy value: the prepare bails there).
  pub filter_options_fn: bool,
  /// `field.admin.condition`, compiled: `keys` are the keys it reads of its third argument
  /// (`{ blockData, operation, path, user }`).
  pub condition: Option<UserFn>,
  /// The field's `beforeDuplicate` hook, one of Payload's own (writePlan.ts `duplicatePlan`).
  pub before_duplicate: Option<DuplicateHook>,
  /// `field.disableDuplicate` (`beforeDuplicate` deletes the field's value).
  pub disable_duplicate: bool,
}

/// Payload's own `beforeDuplicate` hooks (fields/hooks/beforeDuplicate, getDuplicateDocumentData).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DuplicateHook {
  /// `baseIDField`'s `() => new ObjectId().toHexString()`.
  RowId,
  /// Authorship's `delete siblingData[name]` (returns `undefined`).
  Clear,
  /// setDefaultBeforeDuplicate's `unique`: `` `${value} - Copy` `` for a non-blank string.
  Unique,
  /// setDefaultBeforeDuplicate's `localizedUnique`: `` `${value} - ${req.t('general:copy')}` ``.
  LocalizedUnique,
  /// setDefaultBeforeDuplicate's `() => undefined`.
  Undefined,
}

impl DuplicateHook {
  fn parse(s: &str) -> Option<DuplicateHook> {
    Some(match s {
      "rowId" => DuplicateHook::RowId,
      "clear" => DuplicateHook::Clear,
      "unique" => DuplicateHook::Unique,
      "localizedUnique" => DuplicateHook::LocalizedUnique,
      "undefined" => DuplicateHook::Undefined,
      _ => return None,
    })
  }
}

impl Field {
  /// Whether this field or one under it is `unique`.
  pub fn has_unique(&self) -> bool {
    self.unique
      || self.fields.iter().any(Field::has_unique)
      || self.tabs.iter().any(Field::has_unique)
      || self.blocks.iter().any(|b| b.fields.iter().any(Field::has_unique))
  }

  /// `field.blocks.find((block) => block.slug === blockType)`
  pub fn block(&self, block_type: &str) -> Option<&Block> {
    self.blocks.iter().find(|b| b.slug == block_type)
  }
}

/// A block of a `blocks` field (no block references).
#[derive(Debug)]
pub struct Block {
  pub slug: String,
  /// `block.labels?.singular`
  pub label: Label,
  pub fields: Vec<Field>,
}

impl WritePlan {
  /// `config.localization && fieldShouldBeLocalized({ field, parentIsLocalized })`
  pub fn localized_here(&self, field: &Field, parent_is_localized: bool) -> bool {
    self.localization.is_some() && field.localized && !parent_is_localized
  }
}

impl Field {
  /// payload's `fieldAffectsData`.
  pub fn affects_data(&self) -> bool {
    self.name.is_some() && !matches!(self.kind, Kind::Row | Kind::Collapsible | Kind::Tabs | Kind::Ui)
  }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Instance {
  String,
  Number,
  Boolean,
  Date,
  ObjectId,
  Mixed,
  Array,
  Embedded,
}

#[derive(Clone, Debug)]
pub enum PathDefault {
  None,
  Static(JsVal),
  /// mongoose's array default (`[].concat(default)`), run before setters.
  Array(JsVal),
  /// `_id`'s `auto` ObjectId default, run after setters.
  Auto,
  /// A document array's array default (its wrapper of `[].concat(default)`, a function default
  /// without `$runBeforeSetters`): applied after `$set(obj)` when the path is still `undefined`.
  AfterSetters(JsVal),
}

#[derive(Debug)]
pub struct Path {
  pub instance: Instance,
  pub default: PathDefault,
  pub enum_values: Option<Vec<JsVal>>,
  /// Document arrays and single nested subdocuments.
  pub sub: Option<Box<Schema>>,
  pub doc_array: bool,
  /// The element of a primitive array.
  pub element: Option<Box<Path>>,
  /// Embedded discriminators of a document array (blocks): the key and the schema per value.
  pub discriminator_key: Option<String>,
  pub discriminators: IndexMap<String, Schema>,
}

#[derive(Debug)]
pub struct Schema {
  pub tree: Vec<String>,
  pub paths: IndexMap<String, Path>,
  pub nested: Vec<String>,
  pub version_key: Option<String>,
  pub minimize: bool,
}

/// `versions.drafts` (sanitized).
#[derive(Debug)]
pub struct Drafts {
  pub autosave: bool,
  pub localize_status: bool,
  /// `drafts.validate`: drafts are validated too.
  pub validate: bool,
}

#[derive(Debug)]
pub struct Versions {
  pub max: f64,
  pub fields: Vec<Field>,
  pub schema: Schema,
}

/// `config.localization`.
#[derive(Debug)]
pub struct Localization {
  pub default_locale: String,
  pub locale_codes: Vec<String>,
  /// `localization.filterAvailableLocales` is set (a user function).
  pub filter_available_locales: bool,
}

#[derive(Debug)]
pub struct WritePlan {
  pub slug: String,
  /// A global's plan (FUSED_WRITES.md section 14): `slug` is the global's, `schema` its
  /// discriminator schema of the globals model.
  pub global: bool,
  pub localization: Option<Localization>,
  pub timestamps: bool,
  pub allow_additional_keys: bool,
  pub allow_id_on_create: bool,
  pub fields: Vec<Field>,
  /// The slugs of `req.payload.blocks` (the config's global blocks): a row of one of them bails
  /// (upstream's block lookup prefers it over the field's own blocks).
  pub global_blocks: HashSet<String>,
  /// `{ [slug]: customIDType }` of the collections relationship fields reach.
  pub relations: HashMap<String, Option<String>>,
  pub schema: Schema,
  pub versions: Option<Versions>,
  /// `versions.drafts`: `None` without drafts.
  pub drafts: Option<Drafts>,
  /// `req.payload.config` as the validators read it (`defaultMaxTextLength`).
  pub validate_config: JsVal,
  /// `req.payload.collections` as the validators read it (`{ [slug]: { config, customIDType } }`).
  pub validate_collections: JsVal,
  /// `req.payload.db.defaultIDType`.
  pub default_id_type: JsVal,
  /// `collection.sanitizedIndexes` has a unique compound index (`validateUniqueConstraints`
  /// reads the database for it).
  pub unique_indexes: bool,
  /// An upload collection's URL hooks (`OwnHook::UploadUrlBeforeChange`).
  pub upload_url: Option<UploadUrl>,
  /// An auth collection (FUSED_WRITES.md section 17).
  pub auth: Option<AuthPlan>,
}

/// What an auth collection's create / updateByID adds (`auth` of the plan JSON).
#[derive(Clone, Copy, Debug)]
pub struct AuthPlan {
  /// The local strategy (`!disableLocalStrategy`): a create is `registerLocalStrategy` (the
  /// registered-email lookup, the password hash), an update with a password hashes it.
  pub local: bool,
  /// `auth.useSessions`: a password update keeps only the current session.
  pub sessions: bool,
}

/// What the upload URL hooks need (writePlan.ts `probeUploadURL`): the relative URL around the
/// encoded filename per hook (`url`, `original.url`) and `req.payload.config.serverURL`.
#[derive(Clone, Debug, Default)]
pub struct UploadUrl {
  pub url: Option<(String, String)>,
  pub original: Option<(String, String)>,
  pub server_url: Option<String>,
}

fn decode_upload_url(json: Option<&Json>) -> Result<Option<UploadUrl>, String> {
  let Some(json) = json else {
    return Ok(None);
  };
  let around = |key: &str| -> Result<Option<(String, String)>, String> {
    match json.get(key) {
      None => Ok(None),
      Some(Json::Array(parts)) => match parts.as_slice() {
        [Json::String(before), Json::String(after)] => Ok(Some((before.clone(), after.clone()))),
        _ => Err(bad("uploadURL")),
      },
      Some(_) => Err(bad("uploadURL")),
    }
  };
  let server_url = match json.get("serverURL") {
    None | Some(Json::Null) => None,
    Some(Json::String(url)) => Some(url.clone()),
    Some(_) => return Err(bad("uploadURL.serverURL")),
  };
  Ok(Some(UploadUrl { url: around("url")?, original: around("original.url")?, server_url }))
}

fn bad(what: &str) -> String {
  format!("writePlan:{what}")
}

pub fn decode(text: &str) -> Result<WritePlan, String> {
  let json: Json = serde_json::from_str(text).map_err(|e| bad(&e.to_string()))?;
  if json.get("v").and_then(Json::as_u64) != Some(1) {
    return Err(bad("version"));
  }
  let flag = |key: &str| json.get(key).and_then(Json::as_bool).unwrap_or(false);
  let slug = json.get("slug").and_then(Json::as_str).ok_or_else(|| bad("slug"))?.to_string();
  let fields = decode_fields(json.get("fields"))?;
  let mut relations = HashMap::new();
  let mut collections = JsObj::new();
  if let Some(Json::Object(map)) = json.get("relations") {
    for (related, entry) in map {
      let custom = entry.get("customIDType").and_then(Json::as_str).map(str::to_string);
      collections.insert(related.clone(), collection_entry(related, custom.as_deref()));
      relations.insert(related.clone(), custom);
    }
  }
  if !collections.contains_key(&slug) {
    collections.insert(slug.clone(), collection_entry(&slug, None));
  }
  let mut config = JsObj::new();
  if let Some(n) = json.get("defaultMaxTextLength").and_then(Json::as_f64) {
    config.insert("defaultMaxTextLength".to_string(), JsVal::Num(n));
  }
  let versions = match json.get("versions") {
    None | Some(Json::Null) => None,
    Some(v) => Some(Versions {
      max: v.get("max").and_then(Json::as_f64).ok_or_else(|| bad("versions.max"))?,
      fields: decode_fields(v.get("fields"))?,
      schema: decode_schema(v.get("schema").ok_or_else(|| bad("versions.schema"))?)?,
    }),
  };
  let drafts = match json.get("drafts") {
    None | Some(Json::Null) => None,
    Some(d) => {
      let flag = |key: &str| d.get(key).and_then(Json::as_bool).ok_or_else(|| bad("drafts"));
      Some(Drafts { autosave: flag("autosave")?, localize_status: flag("localizeStatus")?, validate: flag("validate")? })
    }
  };
  let localization = match json.get("localization") {
    None | Some(Json::Null) => None,
    Some(l) => Some(Localization {
      default_locale: l.get("defaultLocale").and_then(Json::as_str).ok_or_else(|| bad("localization"))?.to_string(),
      filter_available_locales: l.get("filterAvailableLocales").and_then(Json::as_bool).unwrap_or(false),
      locale_codes: match l.get("localeCodes") {
        Some(Json::Array(codes)) => codes.iter().map(|c| c.as_str().map(str::to_string).ok_or_else(|| bad("localization"))).collect::<Result<_, _>>()?,
        _ => return Err(bad("localization")),
      },
    }),
  };
  Ok(WritePlan {
    localization,
    drafts,
    allow_additional_keys: flag("allowAdditionalKeys"),
    allow_id_on_create: flag("allowIDOnCreate"),
    global: flag("global"),
    default_id_type: json.get("defaultIDType").map(JsVal::from_json).unwrap_or_default(),
    fields,
    global_blocks: match json.get("globalBlocks") {
      None => HashSet::new(),
      Some(Json::Array(slugs)) => {
        slugs.iter().map(|slug| slug.as_str().map(str::to_string).ok_or_else(|| bad("globalBlocks"))).collect::<Result<_, _>>()?
      }
      Some(_) => return Err(bad("globalBlocks")),
    },
    relations,
    schema: decode_schema(json.get("schema").ok_or_else(|| bad("schema"))?)?,
    slug,
    timestamps: flag("timestamps"),
    unique_indexes: flag("uniqueIndexes"),
    upload_url: decode_upload_url(json.get("uploadURL"))?,
    auth: match json.get("auth") {
      None | Some(Json::Null) => None,
      Some(a) => {
        let flag = |key: &str| a.get(key).and_then(Json::as_bool).ok_or_else(|| bad("auth"));
        Some(AuthPlan { local: flag("local")?, sessions: flag("sessions")? })
      }
    },
    validate_collections: JsVal::obj(collections),
    validate_config: JsVal::obj(config),
    versions,
  })
}

/// `req.payload.collections[slug]` as the validators read it: `config.auth` (`email`) and
/// `customIDType` (`relationship`). `email` / `username` read only
/// `config.auth.loginWithUsername`, which eligible auth collections do not set: `false` stands for
/// every collection's `auth` (`false.loginWithUsername` is `undefined`).
fn collection_entry(slug: &str, custom_id_type: Option<&str>) -> JsVal {
  let mut config = JsObj::new();
  config.insert("auth".to_string(), JsVal::Bool(false));
  config.insert("slug".to_string(), JsVal::str(slug));
  let mut entry = JsObj::new();
  entry.insert("config".to_string(), JsVal::obj(config));
  entry.insert("customIDType".to_string(), custom_id_type.map(JsVal::str).unwrap_or_default());
  JsVal::obj(entry)
}

fn decode_label(json: Option<&Json>) -> Label {
  match json {
    None => Label::Absent,
    Some(Json::Bool(false)) => Label::False,
    Some(Json::String(s)) => Label::Str(s.clone()),
    Some(map @ Json::Object(_)) => Label::Map(JsVal::from_json(map)),
    Some(_) => Label::Function,
  }
}

fn decode_fields(json: Option<&Json>) -> Result<Vec<Field>, String> {
  let Some(Json::Array(items)) = json else {
    return Err(bad("fields"));
  };
  items.iter().map(decode_field).collect()
}

fn decode_hooks(json: Option<&Json>) -> Result<Vec<Hook>, String> {
  match json {
    None => Ok(Vec::new()),
    Some(Json::Array(items)) => items
      .iter()
      .map(|item| match item {
        Json::Object(_) => UserFn::decode(item).map(Hook::User),
        _ => item.as_str().and_then(OwnHook::parse).map(Hook::Own).ok_or_else(|| bad("hook")),
      })
      .collect(),
    Some(_) => Err(bad("hooks")),
  }
}

fn decode_field(json: &Json) -> Result<Field, String> {
  let kind = json.get("t").and_then(Json::as_str).and_then(Kind::parse).ok_or_else(|| bad("field.t"))?;
  let flag = |key: &str| json.get(key).is_some_and(|v| v.as_u64() == Some(1) || v.as_bool() == Some(true));
  let default = if flag("rowId") {
    DefaultValue::RowId
  } else if flag("dfn") {
    DefaultValue::Unported
  } else {
    match json.get("d") {
      Some(value) => DefaultValue::Static(JsVal::from_json(value)),
      None => DefaultValue::None,
    }
  };
  let validate = match json.get("val") {
    None => Validate::None,
    Some(Json::Bool(true)) => Validate::True,
    Some(Json::String(name)) if name == "uploadFilename" => Validate::UploadFilename,
    Some(Json::String(name)) => {
      let validator = Validator::from_name(name).ok_or_else(|| bad("field.val"))?;
      Validate::Default(validator, json.get("vo").map(JsVal::from_json).unwrap_or_else(|| JsVal::obj(JsObj::new())))
    }
    Some(user @ Json::Object(_)) => Validate::User(UserFn::decode(user)?),
    Some(_) => return Err(bad("field.val")),
  };
  let relation_to = match json.get("r") {
    None => RelationTo::None,
    Some(Json::String(s)) => RelationTo::One(s.clone()),
    Some(Json::Array(items)) => {
      RelationTo::Many(items.iter().map(|s| s.as_str().map(str::to_string).ok_or_else(|| bad("field.r"))).collect::<Result<_, _>>()?)
    }
    Some(_) => return Err(bad("field.r")),
  };
  let hooks = json.get("hooks");
  let fields = match json.get("f") {
    Some(f) => decode_fields(Some(f))?,
    None => Vec::new(),
  };
  let tabs = match json.get("tabs") {
    Some(tabs @ Json::Array(_)) => {
      let tabs = decode_fields(Some(tabs))?;
      if tabs.iter().any(|tab| tab.kind != Kind::Tab) {
        return Err(bad("field.tabs"));
      }
      tabs
    }
    Some(_) => return Err(bad("field.tabs")),
    None => Vec::new(),
  };
  let lexical = match json.get("lx") {
    Some(lx) => Some(Lexical {
      maps: lx.get("maps").and_then(Json::as_bool).ok_or_else(|| bad("field.lx"))?,
      node_validations: match lx.get("nodeValidations") {
        Some(Json::Object(map)) => map
          .iter()
          .map(|(node_type, list)| {
            let Json::Array(items) = list else { return Err(bad("field.lx")) };
            let validations = items
              .iter()
              .map(|item| match item.get("validation").and_then(Json::as_str) {
                Some("heading") => match item.get("allowed") {
                  Some(Json::Array(tags)) => Ok(NodeValidation::Heading(
                    tags.iter().map(|t| t.as_str().map(str::to_string).ok_or_else(|| bad("field.lx"))).collect::<Result<_, _>>()?,
                  )),
                  _ => Err(bad("field.lx")),
                },
                Some("list") => Ok(NodeValidation::List),
                Some(kind @ ("relationship" | "upload")) => {
                  let strings = |key: &str| -> Result<Vec<String>, String> {
                    match item.get(key) {
                      Some(Json::Array(v)) => v.iter().map(|t| t.as_str().map(str::to_string).ok_or_else(|| bad("field.lx"))).collect(),
                      None => Ok(Vec::new()),
                      _ => Err(bad("field.lx")),
                    }
                  };
                  Ok(if kind == "upload" {
                    NodeValidation::Upload(strings("allowed")?, strings("formState")?)
                  } else {
                    NodeValidation::Relationship(strings("allowed")?)
                  })
                }
                Some("listItem") => Ok(NodeValidation::ListItem),
                _ => Err(bad("field.lx")),
              })
              .collect::<Result<_, _>>()?;
            Ok((node_type.clone(), validations))
          })
          .collect::<Result<_, String>>()?,
        _ => return Err(bad("field.lx")),
      },
      validated: match lx.get("validated") {
        Some(Json::Array(items)) => items.iter().map(|s| s.as_str().map(str::to_string).ok_or_else(|| bad("field.lx"))).collect::<Result<_, _>>()?,
        _ => return Err(bad("field.lx")),
      },
    }),
    None if kind == Kind::RichText => return Err(bad("field.lx")),
    None => None,
  };
  Ok(Field {
    access: json.get("access").and_then(Json::as_u64).map(|i| i as usize),
    condition: json.get("cond").map(UserFn::decode).transpose()?,
    before_change: decode_hooks(hooks.and_then(|h| h.get("beforeChange")))?,
    before_duplicate: match json.get("bd") {
      None => None,
      Some(hook) => Some(hook.as_str().and_then(DuplicateHook::parse).ok_or_else(|| bad("field.bd"))?),
    },
    disable_duplicate: flag("dd"),
    before_validate: decode_hooks(hooks.and_then(|h| h.get("beforeValidate")))?,
    default,
    fields,
    filter_options_fn: flag("fof"),
    has_many: flag("m"),
    kind,
    label: decode_label(json.get("label")),
    lexical,
    localized: flag("l"),
    blocks: match json.get("b") {
      Some(Json::Array(items)) => items
        .iter()
        .map(|b| {
          Ok(Block {
            fields: decode_fields(b.get("f"))?,
            label: decode_label(b.get("label")),
            slug: b.get("slug").and_then(Json::as_str).ok_or_else(|| bad("block.slug"))?.to_string(),
          })
        })
        .collect::<Result<_, String>>()?,
      Some(_) => return Err(bad("field.b")),
      None => Vec::new(),
    },
    name: json.get("n").and_then(Json::as_str).map(str::to_string),
    relation_to,
    required: flag("req"),
    tabs,
    unique: flag("u"),
    validate,
  })
}

fn decode_schema(json: &Json) -> Result<Schema, String> {
  let strings = |key: &str| -> Result<Vec<String>, String> {
    match json.get(key) {
      Some(Json::Array(items)) => items.iter().map(|s| s.as_str().map(str::to_string).ok_or_else(|| bad(key))).collect(),
      _ => Err(bad(key)),
    }
  };
  let Some(Json::Array(items)) = json.get("paths") else {
    return Err(bad("schema.paths"));
  };
  let mut paths = IndexMap::new();
  for item in items {
    let name = item.get("p").and_then(Json::as_str).ok_or_else(|| bad("path.p"))?;
    paths.insert(name.to_string(), decode_path(item)?);
  }
  Ok(Schema {
    minimize: json.get("minimize").and_then(Json::as_bool).unwrap_or(true),
    nested: strings("nested")?,
    paths,
    tree: strings("tree")?,
    version_key: json.get("versionKey").and_then(Json::as_str).map(str::to_string),
  })
}

fn decode_path(json: &Json) -> Result<Path, String> {
  let instance = match json.get("i").and_then(Json::as_str) {
    Some("String") => Instance::String,
    Some("Number") => Instance::Number,
    Some("Boolean") => Instance::Boolean,
    Some("Date") => Instance::Date,
    Some("ObjectId") => Instance::ObjectId,
    Some("Mixed") => Instance::Mixed,
    Some("Array") => Instance::Array,
    Some("Embedded") => Instance::Embedded,
    _ => return Err(bad("path.i")),
  };
  let default = match json.get("d") {
    None => PathDefault::None,
    Some(Json::String(s)) if s == "auto" => PathDefault::Auto,
    Some(d) => match (d.get("s"), d.get("arr"), d.get("after")) {
      (Some(s), None, None) => PathDefault::Static(JsVal::from_json(s)),
      (None, Some(a), None) => PathDefault::Array(JsVal::from_json(a)),
      (None, None, Some(a)) => PathDefault::AfterSetters(JsVal::from_json(a)),
      _ => return Err(bad("path.d")),
    },
  };
  let enum_values = match json.get("enum") {
    Some(Json::Array(items)) => Some(items.iter().map(JsVal::from_json).collect()),
    _ => None,
  };
  let sub = match json.get("sub") {
    Some(sub) => Some(Box::new(decode_schema(sub)?)),
    None => None,
  };
  let element = match json.get("el") {
    Some(el) => Some(Box::new(decode_path(el)?)),
    None => None,
  };
  let mut discriminators = IndexMap::new();
  if let Some(Json::Object(map)) = json.get("disc") {
    for (name, schema) in map {
      discriminators.insert(name.clone(), decode_schema(schema)?);
    }
  }
  Ok(Path {
    discriminator_key: json.get("dk").and_then(Json::as_str).map(str::to_string),
    discriminators,
    doc_array: json.get("k").and_then(Json::as_str) == Some("docArray"),
    default,
    element,
    enum_values,
    instance,
    sub,
  })
}

fn registry() -> &'static Mutex<Vec<Arc<WritePlan>>> {
  static REGISTRY: OnceLock<Mutex<Vec<Arc<WritePlan>>>> = OnceLock::new();
  REGISTRY.get_or_init(|| Mutex::new(Vec::new()))
}

/// Registers a write plan (its JSON text), returns its id.
pub fn register_write_plan(json: &str) -> Result<u32, String> {
  let plan = decode(json)?;
  let mut plans = registry().lock().unwrap_or_else(|e| e.into_inner());
  plans.push(Arc::new(plan));
  Ok((plans.len() - 1) as u32)
}

pub fn write_plan(id: u32) -> Option<Arc<WritePlan>> {
  registry().lock().unwrap_or_else(|e| e.into_inner()).get(id as usize).cloned()
}
