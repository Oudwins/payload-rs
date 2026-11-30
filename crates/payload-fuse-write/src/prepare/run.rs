//! The state one prepare call shares between its traversal tasks.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use payload_engine::js::JsVal;

use super::exec::Exec;
use super::heap::{Heap, Ref, V};
use super::plan::WritePlan;
use super::{Bail, Entropy, FieldError, IdUse};
use payload_core_validate::Translate;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
  Create,
  Update,
}

impl Operation {
  pub fn name(self) -> &'static str {
    match self {
      Operation::Create => "create",
      Operation::Update => "update",
    }
  }
}

pub struct Run<'e> {
  pub plan: &'e WritePlan,
  pub operation: Operation,
  pub override_access: bool,
  /// `WriteCtx::field_access`
  pub field_access: &'e [Option<bool>],
  /// `req.context?.isRestoringVersion`
  pub restoring_version: bool,
  /// `req.user` as `{ relationTo, value }` parts.
  pub user: Option<(String, JsVal)>,
  pub id: Option<JsVal>,
  /// `req.locale`
  pub locale: Option<String>,
  /// beforeChange's `mergeLocaleActions`: `(siblingData, siblingDocWithLocales, field name)`.
  pub merge_locale_actions: RefCell<Vec<(Ref, V, String)>>,
  pub t: Option<&'e dyn Translate>,
  pub language: &'e str,
  pub fallback_language: &'e [String],
  pub heap: RefCell<Heap>,
  pub entropy: RefCell<&'e mut dyn Entropy>,
  pub bail: RefCell<Option<Bail>>,
  pub errors: RefCell<Vec<FieldError>>,
  /// `req.context._submittedAuthorshipFields` once set (a heap object).
  pub submitted: Cell<Option<Ref>>,
  /// `req.context.internal` once lexical's `beforeValidate` created it (a heap object).
  pub internal: Cell<Option<Ref>>,
  /// The top-level `data` of the running `beforeChange`.
  pub root_data: Cell<Option<Ref>>,
  /// `req.context._isNewDoc` once set.
  pub is_new_doc: Cell<Option<bool>>,
  /// The order the context keys were first set.
  pub context_order: RefCell<Vec<&'static str>>,
  /// The `onFieldAccess` result beforeValidate reported for the path `_status` (create.ts /
  /// update.ts `statusFieldAccess`; `false` when the field was never reached).
  pub status_field_access: Cell<bool>,
  /// `isSavingDraft` of the operation.
  pub saving_draft: bool,
  /// The operation's `autosave` argument.
  pub autosave: bool,
  /// A `validateLocalWithLocaleKeyedData` pass (runValidationLifecycle with
  /// `skipMutationHooks`): beforeChange with `skipHooks` and `isValidationOperation`; its
  /// `mergeLocaleActions` change only the pass's discarded data and are not run.
  pub validation_pass: bool,
  /// `req` as compiled user functions see it (`WriteCtx::req`; a validation pass: its locale).
  pub req: Option<payload_fn_ir::Value>,
  /// The compiled functions this call already used (`user_fn_lane_call`).
  pub checked: RefCell<Vec<payload_fn_ir::FnId>>,
  /// The top-level `doc` of the running `beforeChange` (`originalDoc`).
  pub root_doc: RefCell<V>,
  /// `WriteCtx::auth`.
  pub auth: Option<super::AuthCtx>,
}

impl<'e> Run<'e> {
  /// The first use of compiled function `id` in this call is one lane call
  /// (FN_COMPILE_CONTRACT.md "Lanes"): a de-optimised function, or a call guard mode wants to
  /// see, bails (the exact lane calls the JS function, where the call-site guard verifies it).
  pub fn user_fn_lane_call(&self, id: payload_fn_ir::FnId) -> Result<(), Bail> {
    let mut checked = self.checked.borrow_mut();
    if checked.contains(&id) {
      return Ok(());
    }
    checked.push(id);
    if !payload_fn_ir::registry::is_active(id) {
      return Err(Bail::new("fn:inactive"));
    }
    if payload_fn_ir::guard::lane_should_verify(id) {
      return Err(Bail::new("fn:verify"));
    }
    Ok(())
  }

  pub fn fail(&self, bail: Bail) {
    let mut slot = self.bail.borrow_mut();
    if slot.is_none() {
      *slot = Some(bail);
    }
  }

  pub fn failed(&self) -> bool {
    self.bail.borrow().is_some()
  }

  /// Records a bail and reports whether the step must stop.
  pub fn check<T>(&self, result: Result<T, Bail>) -> Option<T> {
    match result {
      Ok(value) => Some(value),
      Err(bail) => {
        self.fail(bail);
        None
      }
    }
  }

  pub fn now(&self) -> Result<f64, Bail> {
    self.entropy.borrow_mut().now()
  }

  pub fn object_id(&self, used_for: IdUse) -> Result<[u8; 12], Bail> {
    self.entropy.borrow_mut().object_id(used_for)
  }

  pub fn get(&self, obj: &V, key: &str) -> V {
    self.heap.borrow().get(obj, key)
  }

  pub fn set(&self, obj: Ref, key: &str, value: V) -> Result<(), Bail> {
    self.heap.borrow_mut().set(obj, key, value)
  }

  pub fn note_context(&self, key: &'static str) {
    let mut order = self.context_order.borrow_mut();
    if !order.contains(&key) {
      order.push(key);
    }
  }
}

/// What every traversal task holds: the call's state and the executor.
pub struct S<'r, 'e> {
  pub run: &'r Run<'e>,
  pub exec: Rc<Exec<'r>>,
}

impl<'r, 'e> Clone for S<'r, 'e> {
  fn clone(&self) -> Self {
    S { run: self.run, exec: self.exec.clone() }
  }
}
