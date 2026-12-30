// Keep passive failures from interrupting edits or changing the selection.
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing ||
      event.ctrlKey || event.shiftKey || event.altKey || event.metaKey ||
      event.target.closest?.('select, input[type=search], [role=combobox]') ||
      document.querySelector('dialog[open]')) return;
  const buttons = [...document.querySelectorAll('[role=alert] [data-dismiss-error]')]
    .filter(button => button.getClientRects().length).reverse();
  const button = buttons.find(item => item === document.activeElement) ||
    buttons.find(item => !item.closest('[data-storage-error]')) || buttons[0];
  if (!button) return;
  event.preventDefault();
  button.dispatchEvent(new Event('dismiss-error'));
});

function bindDismiss(button, close) {
  button.dataset.dismissError = '';
  button.setAttribute('aria-keyshortcuts', 'Escape');
  button.addEventListener('click', () => close(true));
  button.addEventListener('dismiss-error', () =>
    close(document.activeElement === button || document.activeElement === document.body));
}

function safeCauses(error) {
  const causes = [];
  for (let cause = error; cause && causes.length < 3; cause = cause.cause) {
    // Exception text, stacks and URLs can contain the author's material.
    causes.push(['TypeError','TimeoutError','AbortError','NetworkError','SyntaxError','NotReadableError','NotFoundError','SecurityError'].includes(cause.name)
      ? cause.name : 'Error');
  }
  return causes;
}

function showSaveError(feedback, action, reason, target, error, stage = 'confirmation', video = null) {
  // A lost reply may follow a committed write. Never replay or log the payload.
  const heading = document.createElement('strong');
  heading.textContent = 'ERROR';
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'button';
  dismiss.textContent = 'Dismiss';
  const detail = document.createElement('small');
  const id = video?.[2] || Array.from(crypto.getRandomValues(new Uint8Array(6)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const causes = video ? [video[1]] : safeCauses(error);
  const record = { utc: new Date().toISOString(), id, action, reason, stage, causes,
    build: typeof booksiteClientBuild === 'string' ? booksiteClientBuild : 'unknown',
    postcondition: reason === 'conflict' || reason === 'video-processing' || /^http-4/.test(reason) ? 'rejected' : 'unconfirmed',
    rollback: 'not-attempted', recovery: reason === 'video-processing' ? 'check-storage-and-encoder' : 'check-before-retry' };
  const key = 'booksite-last-save-error';
  const encoded = JSON.stringify(record);
  try {
    localStorage.setItem(key, encoded);
    if (localStorage.getItem(key) !== encoded) record.logFailure = 'readback';
  } catch {
    record.logFailure = 'storage';
  }
  detail.textContent = 'Reference ' + id;
  if (record.logFailure) {
    detail.textContent += '. The local error log could not be saved. Check the console.';
    console.error('Booksite save', JSON.stringify(record));
  }
  bindDismiss(dismiss, restore => {
    feedback.setAttribute('role', 'status');
    heading.remove();
    dismiss.remove();
    detail.remove();
    if (restore) target?.focus({ preventScroll: !feedback.hasAttribute('data-form-result') });
  });
  feedback.setAttribute('role', 'alert');
  feedback.prepend(heading);
  feedback.append(detail, dismiss);
}

// Owner and member forms use the same close check in browsers and WebView2.
bindGuardedStudio();
function bindGuardedStudio() {
  const guardedStudio = document.querySelector('.studio.profile, [data-novel-creation]');
  if (!guardedStudio) return;
  const forms = [...guardedStudio.querySelectorAll('form')];
  const dirty = form => [...form.elements].some(field => {
    if (field instanceof HTMLSelectElement) {
      const selected = [...field.options].findIndex(option => option.defaultSelected);
      return field.selectedIndex !== (selected < 0 && field.length ? 0 : selected);
    }
    if (field instanceof HTMLTextAreaElement) return field.value !== field.defaultValue;
    if (!(field instanceof HTMLInputElement)) return false;
    if (field.type === 'file') return field.files.length > 0;
    if (field.type === 'radio' || field.type === 'checkbox') return field.checked !== field.defaultChecked;
    return field.value !== field.defaultValue;
  });
  const guard = event => {
    if (!forms.some(dirty)) return;
    event.preventDefault();
    event.returnValue = true;
  };
  const sync = () => window.addEventListener('beforeunload', guard);
  window.addEventListener('pageshow', sync);
  const post = guardedStudio.querySelector('form[enctype="multipart/form-data"][action$="/posts"]');
  const novel = guardedStudio.matches('[data-novel-creation]') ? forms[0] : null;
  const bio = guardedStudio.querySelector('form[action$="/bio"]');
  const cover = guardedStudio.querySelector('form[action$="/cover"]');
  const submitOnce = async submission => {
    const publishing = submission === post;
    const settings = !novel && !publishing;
    guardedStudio.querySelector(':scope > [role="status"]:not([data-form-result])')?.remove();
    if (submission.nextElementSibling?.hasAttribute('data-form-result')) submission.nextElementSibling.remove();
    const result = document.createElement('p');
    result.dataset.formResult = '';
    result.dataset.saveStatus = '';
    const action = novel ? 'novel' : publishing ? 'post' : submission === bio ? 'bio' : 'cover';
    const fail = (reason, error, video) => {
      // Keep an earlier recovery link inline instead of stacking fixed alerts.
      for (const prior of guardedStudio.querySelectorAll('[data-form-result][role="alert"]'))
        prior.setAttribute('role', 'status');
      showSaveError(result, action, reason, result.querySelector('a') || submission.querySelector('button'), error, stage, video);
    };
    result.setAttribute('role', 'status');
    submission.after(result);
    const listing = new URL(location.pathname, location.origin);
    const data = new FormData(submission);
    const expected = novel
      ? new URL(listing.pathname + '/' + encodeURIComponent(data.get('slug')), listing)
      : new URL('?status=' + (publishing ? 'post' : submission === bio ? 'bio' : 'cover'), listing);
    let stage = 'request';
    const unconfirmed = (reason = 'unconfirmed', error) => {
      const review = document.createElement('a');
      review.href = listing.href;
      review.target = '_blank';
      review.rel = 'noopener';
      review.textContent = novel ? 'Check your novels in another tab' :
        publishing ? 'Check published posts in another tab' : 'Check your profile in another tab';
      result.replaceChildren(novel ? 'Creation unconfirmed. ' :
        publishing ? 'Publication unconfirmed. ' : 'Save unconfirmed. ', review, ' before trying again.');
      fail(reason, error);
    };
    // Keep the original fields mounted until the same editor confirms publication.
    for (const form of forms) form.inert = true;
    result.textContent = novel ? 'Creating…' : publishing ? 'Publishing…' : 'Saving…';
    try {
      const response = await fetch(submission.action, {
        method: 'POST', mode: 'same-origin', body: publishing ? data : new URLSearchParams(data), cache: 'no-store',
        signal: AbortSignal.timeout(120000)
      });
      stage = 'confirmation';
      if (response.ok && response.redirected && response.url === expected.href) {
        if (!novel && (settings || forms.some(form => form !== submission && dirty(form)))) {
          const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
          const fresh = doc.querySelector('.studio.profile');
          const match = form => [...(fresh?.querySelectorAll('form') || [])].find(candidate =>
            candidate.getAttribute('action') === form.getAttribute('action'));
          const saved = match(submission);
          const key = submission === bio ? 'body' : 'coverPostId';
          if (!saved || !fresh.querySelector('[role="status"]') ||
              (settings && saved.elements.namedItem(key)?.value !== data.get(key).trim())) {
            unconfirmed();
            return;
          }
          // A settings save owns only its own control. Keep the file picker
          // and any warning about an unconfirmed post mounted and untouched.
          if (settings) {
            const field = submission.elements.namedItem(key);
            const value = saved.elements.namedItem(key).value;
            const current = field.value;
            if (field instanceof HTMLSelectElement) {
              for (const option of field.options) option.defaultSelected = option.value === value;
            } else field.defaultValue = value;
            field.value = current === data.get(key) ? value : current;
            result.textContent = fresh.querySelector('[role="status"]').textContent;
            return;
          }
          // Refresh the published list without discarding unfinished settings.
          const pending = forms.filter(form => form !== submission && dirty(form));
          if (pending.some(form => !match(form))) {
            unconfirmed();
            return;
          }
          for (const form of pending) {
            form.inert = false;
            const note = form.nextElementSibling;
            if (note?.hasAttribute('data-form-result')) match(form).replaceWith(form, note);
            else match(form).replaceWith(form);
          }
          window.removeEventListener('pageshow', sync);
          window.removeEventListener('beforeunload', guard);
          guardedStudio.replaceWith(fresh);
          bindGuardedStudio();
          history.replaceState(null, '', expected);
          fresh.querySelector('[role="status"]').scrollIntoView({ block: 'nearest' });
          return;
        }
        submission.reset();
        result.textContent = novel ? 'Novel created.' : 'Post published.';
        window.removeEventListener('beforeunload', guard);
        location.assign(expected);
        setTimeout(sync, 1000);
        return;
      }
      const video = publishing && !response.redirected && response.status === 502 &&
        /^video-rejected:(missing|storage|interrupted|encoder):([a-f0-9]{12})$/.exec(response.headers.get('X-Booksite-Post'));
      if (video) {
        const advice = {
          missing: 'Extract the full Booksite ZIP before retrying.',
          storage: 'Check free space and folder permissions before retrying.',
          interrupted: 'Try a shorter clip or reduce the resolution.',
          encoder: 'Check that the video plays and try exporting it again.'
        };
        result.textContent = 'Video processing failed. Nothing was posted. ' + advice[video[1]];
        fail('video-processing', null, video);
        return;
      }
      if (!response.redirected && [400, 403, 404, 409, 413, 503].includes(response.status)) {
        const error = new DOMParser().parseFromString(await response.text(), 'text/html');
        const reason = error.querySelector('main .catalog h1');
        if (reason) {
          result.textContent = [reason.textContent, reason.nextElementSibling?.textContent].join('. ');
          fail('http-' + response.status);
          return;
        }
      }
      unconfirmed();
    } catch (error) {
      unconfirmed('connection', error);
    } finally {
      for (const form of forms) form.inert = false;
      result.scrollIntoView({ block: 'nearest' });
    }
  };
  guardedStudio.addEventListener('submit', event => {
    if (event.defaultPrevented) return;
    if (event.target.inert) {
      event.preventDefault();
      return;
    }
    if ([novel, post, bio, cover].includes(event.target)) {
      event.preventDefault();
      void submitOnce(event.target);
      return;
    }
    const other = forms.find(form => form !== event.target && dirty(form));
    if (other && !window.confirm('Discard unsaved changes in the other profile form?')) {
      event.preventDefault();
      return;
    }
    window.removeEventListener('beforeunload', guard);
    // Restore protection if the navigation is interrupted.
    setTimeout(sync, 1000);
  });
  sync();
}

function saveShortcut(event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
      event.isComposing || event.key.toLowerCase() !== 's') return false;
  event.preventDefault();
  return !event.repeat;
}

function implicitSave(event) {
  return event.key === 'Enter' && !event.isComposing &&
    event.target.matches('input[type="text"], input:not([type]), input[type="number"]');
}

function protectEditor(hasEdits) {
  // A stopped POST leaves this document alive. Only its own departure may
  // skip the warning, even if the author doesn't type again before leaving.
  let pendingSubmit;
  const guard = event => {
    if (pendingSubmit && !pendingSubmit.defaultPrevented) {
      pendingSubmit = null;
      return;
    }
    event.preventDefault();
    event.returnValue = true;
  };
  const remove = () => window.removeEventListener('beforeunload', guard);
  const sync = () => {
    pendingSubmit = null;
    if (hasEdits()) window.addEventListener('beforeunload', guard);
    else remove();
  };
  return { sync, remove, allowSubmit(event) { pendingSubmit = event; } };
}

const alternativeForms = Array.from(document.querySelectorAll('[data-alternative-editor]'));
const compositionForm = document.querySelector('[data-compose-alternative]');
const writingForms = compositionForm ? [...alternativeForms, compositionForm] : alternativeForms;
const pendingRecovery = new Set(document.querySelectorAll('[data-comparison-recovery]'));
// Loading an edit dismisses its pending warning, but the form still targets
// the newer saved revision until an explicit save returns a fresh page.
const reviewingRecovery = pendingRecovery.size > 0;
if (writingForms.length || pendingRecovery.size) {
  const separate = document.querySelector('[data-separate-composition]');
  const changed = form => form === compositionForm && separate ? !separate.checked : ['name', 'body'].some(key => {
    const field = form.elements[key];
    return field.value !== field.defaultValue;
  });
  const hasUnsavedWork = (saving = []) =>
    pendingRecovery.size > 0 || writingForms.some(form => !saving.includes(form) && changed(form));
  function protectRecovery(event, status) {
    if (!pendingRecovery.size) return false;
    event.preventDefault();
    status.textContent = 'Review the recovered edits before saving. Load each edit or mark it reviewed.';
    return true;
  }
  function protectComposition(event, status) {
    if (!compositionForm || !changed(compositionForm)) return false;
    event.preventDefault();
    status.textContent = alternativeForms.some(changed)
      ? 'Use “Save all three” under the combined alternative to keep all edits.' +
        (separate ? ' If you reached the limit, copy the combined version elsewhere and confirm below.' : '')
      : 'Save the combined alternative first to keep your edits.';
    compositionForm.closest('details').open = true;
    return true;
  }
  const { sync, allowSubmit } = protectEditor(hasUnsavedWork);
  for (const form of writingForms) {
    // Match the server's trimmed required fields. Blank alternative bodies
    // are valid, but a blank draft or composition would lose the whole editor.
    for (const field of form.querySelectorAll('[required]')) {
      const validate = () => field.setCustomValidity(field.value && !field.value.trim()
        ? (field.name === 'name' ? 'Enter a name with more than spaces.' : 'Enter text with more than spaces.')
        : '');
      field.addEventListener('input', validate);
      window.addEventListener('pageshow', validate);
      validate();
    }
    form.addEventListener('input', sync);
    form.addEventListener('submit', event => {
      if (!hasUnsavedWork([form])) allowSubmit(event);
    });
  }
  for (const recovery of pendingRecovery) {
    const reviewed = recovery.querySelector('[data-reviewed]');
    recovery.querySelector('[data-review-label]').hidden = false;
    reviewed.addEventListener('change', () => {
      if (reviewed.checked) pendingRecovery.delete(recovery);
      else pendingRecovery.add(recovery);
      sync();
    });
  }
  for (const button of document.querySelectorAll('[data-load-recovery]')) {
    const form = alternativeForms.find(candidate => candidate.elements.id.value === button.dataset.loadRecovery);
    if (!form) continue;
    const recovery = button.closest('[data-comparison-recovery]');
    const status = recovery.querySelector('[role="status"]');
    button.hidden = false;
    button.addEventListener('click', () => {
      if (changed(form)) {
        status.textContent = 'This pane already has unsaved changes. Copy any remaining text manually.';
        return;
      }
      form.elements.name.value = recovery.querySelector('input').value;
      form.elements.body.value = recovery.querySelector('textarea').value;
      form.elements.body.dispatchEvent(new Event('input', { bubbles: true }));
      pendingRecovery.delete(recovery);
      recovery.querySelector('[data-reviewed]').checked = true;
      form.elements.body.focus();
      status.textContent = 'Unsaved edit loaded. Save when you are ready.';
      sync();
    });
  }
  if (compositionForm) {
    if (separate) {
      separate.closest('[data-separate-label]').hidden = false;
      separate.checked = false;
      compositionForm.addEventListener('input', () => { separate.checked = false; }, true);
      separate.addEventListener('change', sync);
    }
    const status = compositionForm.querySelector('[data-compose-status]');
    const button = compositionForm.querySelector('button[type="submit"]');
    button.setAttribute('aria-keyshortcuts', 'Control+S Meta+S');
    const protectPanes = event => {
      if (protectRecovery(event, status)) return true;
      if (!alternativeForms.some(changed)) return false;
      event.preventDefault();
      status.textContent = 'The comparison has unsaved edits. Use “Save all three” to keep them with the combined alternative.';
      return true;
    };
    compositionForm.addEventListener('submit', protectPanes);
    compositionForm.addEventListener('keydown', event => {
      if (!saveShortcut(event)) return;
      if (!protectPanes(event)) compositionForm.requestSubmit(button);
    });
    for (const form of writingForms) form.addEventListener('input', () => { status.textContent = ''; });
  }
  const saveBoth = document.querySelector('[data-save-both-alternatives]');
  // Match only this tab's successful redirect. Keep all author data out of
  // storage and the receipt, and never treat a reload as another save.
  const receiptKey = 'booksite-comparison-submit';
  const saved = document.querySelector('[data-comparison-saved]');
  if (location.hash.startsWith('#saved-')) {
    try {
      if (sessionStorage.getItem(receiptKey) === location.hash.slice(7)) {
        sessionStorage.removeItem(receiptKey);
        saved.hidden = false;
      }
    } catch { /* Storage is optional. The saved panes still open. */ }
    history.replaceState(null, '', location.pathname + location.search);
  }
  window.addEventListener('pagehide', () => { saved.hidden = true; });
  for (const form of writingForms) form.addEventListener('input', () => { saved.hidden = true; });
  // Chromium may construct form data more than once for one submission.
  // Issue the receipt after the pane-level validation handlers have run.
  const savingForms = [...writingForms, saveBoth, document.querySelector('[data-save-all]')];
  document.addEventListener('submit', event => {
    const form = event.target;
    if (event.defaultPrevented || !savingForms.includes(form)) return;
    saved.hidden = true;
    const check = document.createElement('a');
    const comparison = new URL(form.action);
    comparison.searchParams.delete('alternative');
    check.href = comparison.href;
    check.target = '_blank';
    check.rel = 'noopener';
    check.textContent = 'Check saved versions in a new tab';
    form.querySelector('[role="status"]').replaceChildren('Save not yet confirmed. ', check, ' before retrying.');
    // Both ways to create a combined alternative share one server-issued receipt.
    const existing = form.elements.namedItem('receipt');
    try {
      const receipt = existing ?? document.createElement('input');
      receipt.type = 'hidden';
      receipt.name = 'receipt';
      if (!existing) receipt.value = crypto.randomUUID();
      sessionStorage.setItem(receiptKey, receipt.value);
      if (!existing) form.append(receipt);
    } catch { /* A normal form submission still works without a receipt. */ }
  });
  for (const form of alternativeForms) {
    const status = form.querySelector('[data-alternative-save-status]');
    const count = form.closest('section').querySelector('[data-comparison-words]');
    const updateCount = () => {
      const words = form.elements.body.value.match(/\S+/g)?.length ?? 0;
      count.textContent = words + (words === 1 ? ' word' : ' words');
    };
    form.elements.body.addEventListener('input', updateCount);
    window.addEventListener('pageshow', updateCount);
    form.addEventListener('submit', event => {
      if (protectRecovery(event, status) || protectComposition(event, status)) return;
      if (saveBoth && alternativeForms.some(peer => peer !== form && changed(peer))) {
        event.preventDefault();
        status.textContent = 'The other version has unsaved edits. Use “' +
          saveBoth.querySelector('button').textContent + '” to keep both.';
      }
    });
    if (saveBoth) {
      separate?.addEventListener('change', () => { status.textContent = ''; });
      for (const pane of writingForms) {
        pane.addEventListener('input', () => { status.textContent = ''; });
      }
    }
    form.addEventListener('keydown', event => {
      if (!saveShortcut(event) && !(reviewingRecovery && implicitSave(event))) return;
      event.preventDefault();
      if (protectRecovery(event, status)) return;
      if (protectComposition(event, status)) return;
      const edited = alternativeForms.filter(changed);
      if (!edited.length) {
        status.textContent = 'No changes to save.';
        return;
      }
      const target = edited.length === 1 ? edited[0] : saveBoth;
      if (reviewingRecovery) {
        status.textContent = 'Review the recovered edits. Choose “' +
          target.querySelector('button[type="submit"]').textContent + '” to replace the saved text.';
        return;
      }
      target.requestSubmit();
    });
  }
  if (saveBoth && alternativeForms.length === 2) {
    saveBoth.hidden = false;
    const pairStatus = saveBoth.querySelector('[role="status"]');
    separate?.addEventListener('change', () => { pairStatus.textContent = ''; });
    for (const pane of writingForms) pane.addEventListener('input', () => { pairStatus.textContent = ''; });
    saveBoth.addEventListener('submit', event => {
      if (protectRecovery(event, pairStatus) || protectComposition(event, pairStatus)) return;
      if (!alternativeForms.every(form => form.reportValidity())) {
        event.preventDefault();
        return;
      }
      if (!hasUnsavedWork(alternativeForms)) allowSubmit(event);
    });
    const addPanes = event => {
      for (const [index, form] of alternativeForms.entries()) {
        const side = index === 0 ? 'left' : 'right';
        for (const name of ['id', 'revision', 'name', 'body'])
          event.formData.set(side + '-' + name, form.elements[name].value);
      }
    };
    saveBoth.addEventListener('formdata', addPanes);
    const saveAll = document.querySelector('[data-save-all]');
    if (saveAll && compositionForm) {
      const feedback = saveAll.querySelector('[role="status"]');
      const refresh = () => {
        saveAll.hidden = !alternativeForms.some(changed) || !changed(compositionForm);
        feedback.textContent = '';
      };
      for (const form of writingForms) form.addEventListener('input', refresh);
      separate?.addEventListener('change', refresh);
      window.addEventListener('pageshow', refresh);
      refresh();
      saveAll.addEventListener('submit', event => {
        if (pendingRecovery.size || saveAll.hidden) {
          event.preventDefault();
          feedback.textContent = 'Review the recovered edits before saving.';
          return;
        }
        if (!writingForms.every(form => form.reportValidity())) {
          event.preventDefault();
          return;
        }
        allowSubmit(event);
      });
      saveAll.addEventListener('formdata', event => {
        addPanes(event);
        for (const name of ['revision', 'name', 'body'])
          event.formData.set(name, compositionForm.elements[name].value);
      });
    }
  }
  window.addEventListener('pageshow', sync);
  sync();
}

// Unlike setRangeText, the browser's insertText command participates in
// native Undo/Redo and fires input for the unsaved-work guard.
function replaceInHistory(editor, start, end, replacement, focusOptions) {
  const expected = editor.value.slice(0, start) + replacement + editor.value.slice(end);
  editor.focus(focusOptions);
  editor.setSelectionRange(start, end);
  try {
    if (document.activeElement === editor) document.execCommand('insertText', false, replacement);
  } catch {
    // The resulting text is authoritative even if the command throws.
  }
  return editor.value === expected;
}

function insertPassage(editor, position, text, status) {
  const original = editor.value;
  const inserted = replaceInHistory(editor, position, position, text);
  document.querySelector('[data-comparison-error]')?.remove();
  if (inserted) return true;
  status.textContent = editor.value === original
    ? 'Could not insert the selection. Copy and paste it manually.'
    : 'The inserted text differs. Review the edit before saving.';
  reportSessionFailure('comparison', 'insert', status.textContent, editor);
  return false;
}

const passageStatus = document.querySelector('[data-copy-status]');
const restoredSelections = new WeakMap();
function selectedPassage(source, button) {
  const { selectionStart: start, selectionEnd: end } = source;
  const text = source.value.slice(start, end);
  const restored = restoredSelections.get(source);
  if (restored && restored.start === start && restored.end === end && restored.button !== button) {
    // Position survives navigation. Moving that passage into a draft is a
    // separate decision, especially if the highlight has scrolled offscreen.
    restored.button = button;
    const excerpt = text.length > 80 ? text.slice(0, 77) + '…' : text;
    selectionProblem(source, 'Restored selection “' + excerpt + '”. Select another passage or choose “' +
      button.textContent + '” again to use it.');
    return null;
  }
  restoredSelections.delete(source);
  return text;
}

function selectionProblem(source, message) {
  // The other pane and the composition form may be several screens away.
  (source.closest('label') || source).before(passageStatus);
  passageStatus.textContent = message;
  source.focus({ preventScroll: true });
  passageStatus.scrollIntoView({ block: 'start' });
}

if (compositionForm) {
  const editor = compositionForm.elements.body;
  const status = compositionForm.querySelector('[data-compose-status]');
  for (const button of document.querySelectorAll('[data-compose-selection]')) {
    const source = button.closest('section').querySelector('[data-comparison-text]');
    button.hidden = false;
    button.addEventListener('click', () => {
      const text = selectedPassage(source, button);
      if (text === null) return;
      if (!text.trim()) {
        return selectionProblem(source, 'Select text to add to the combined version first.');
      }
      const separator = editor.value ? '\n\n' : '';
      if (editor.value.length + separator.length + text.length > editor.maxLength) {
        return selectionProblem(source, 'Select less text to fit the combined version’s length limit.');
      }
      passageStatus.textContent = '';
      compositionForm.closest('details').open = true;
      if (!insertPassage(editor, editor.value.length, separator + text, status)) return;
      status.textContent = 'Selection added.';
    });
  }
}

// Suppress repeated scroll faults until the affected value is verified again.
const storageFailures = new Set();
// Storage may accept writes even when reading the previous value is denied.
// null means absent. undefined means preserve the existing value.
function readPosition(storage, key, action) {
  try {
    const value = window[storage].getItem(key);
    storageFailures.delete(action + ':' + key);
    return value;
  } catch {
    reportStorageFailure(action, key);
    return undefined;
  }
}
function savePosition(storage, key, value, action) {
  const readAction = storage === 'sessionStorage' ? 'comparison-read' : 'read';
  if (readPosition(storage, key, readAction) === undefined) return;
  try {
    const store = window[storage];
    const encoded = String(value);
    store.setItem(key, encoded);
    if (store.getItem(key) !== encoded) {
      reportStorageFailure(action, key, 'readback');
      return;
    }
    storageFailures.delete(action + ':' + key);
  } catch {
    reportStorageFailure(action, key, 'storage');
  }
}
const comparison = document.querySelector('[data-comparison-chapter]');
if (comparison) {
  const editors = [...comparison.querySelectorAll('[data-comparison-text]')];
  const versionName = editor => {
    const name = editor.form.elements.name;
    return name.value.trim() || name.defaultValue;
  };
  const reader = document.querySelector('[data-comparison-reading-text]')?.closest('dialog');
  if (typeof reader?.showModal === 'function') {
    const title = reader.querySelector('h2');
    const text = reader.querySelector('[data-comparison-reading-text]');
    for (const button of comparison.querySelectorAll('[data-read-comparison]')) {
      const editor = button.closest('section').querySelector('[data-comparison-text]');
      button.hidden = false;
      button.addEventListener('click', () => {
        title.textContent = versionName(editor);
        text.textContent = editor.value || 'This version is empty.';
        reader.showModal();
        text.scrollTop = 0;
      });
    }
  }
  const together = document.querySelector('[data-sync-comparison]');
  const preview = document.querySelector('.comparison-difference-preview');
  if (editors.length === 2 && typeof preview?.showModal === 'function') {
    const button = document.querySelector('[data-preview-differences]');
    const status = document.querySelector('[data-preview-differences-status]');
    const result = preview.querySelector('[data-preview-differences-result]');
    const element = (tag, text, className = '') => {
      const node = document.createElement(tag);
      node.className = className;
      node.textContent = text;
      return node;
    };
    button.hidden = false;
    let loading = false;
    button.addEventListener('click', async () => {
      if (loading) return;
      loading = true;
      document.querySelector('[data-comparison-error]')?.remove();
      status.textContent = 'Opening comparison…';
      try {
        const { compareChapterParagraphs } = await import('/chapter-differences.mjs');
        const { changes, coarse } = compareChapterParagraphs(editors[0].value, editors[1].value);
        const names = { left: versionName(editors[0]), right: versionName(editors[1]) };
        result.replaceChildren();
        if (coarse) result.append(element('p', 'Long comparison. Some unchanged paragraphs may appear with nearby edits.'));
        if (!changes.length) result.append(element('p', 'The current paragraphs match.'));
        for (const change of changes) {
          const section = element('section', '', 'chapter-difference');
          for (const side of ['left', 'right']) {
            if (!change[side].length) continue;
            const column = element('div', '', 'difference-' + side);
            column.append(element('h3', 'Only on the ' + side + ' · ' + names[side]), element('p', change[side].join('\n\n')));
            section.append(column);
          }
          result.append(section);
        }
        preview.showModal();
        result.scrollTop = 0;
      } catch {
        reportSessionFailure('comparison', 'preview',
          'The comparison could not open. Choose “Compare current edits” to retry.', button);
      } finally {
        status.textContent = '';
        loading = false;
      }
    });
  }
  const chapter = location.pathname + '?chapter=' + comparison.dataset.comparisonChapter;
  const storageKey = 'booksite-comparison-position';
  const expectedScroll = new WeakMap();
  const setScroll = (editor, top) => {
    editor.scrollTop = top;
    expectedScroll.set(editor, editor.scrollTop);
  };
  const positions = Object.create(null);
  const restored = readPosition('sessionStorage', storageKey, 'comparison-read');
  let damaged = false;
  let stored;
  try {
    if (restored != null) stored = JSON.parse(restored);
  } catch {
    damaged = true;
  }
  if (restored != null && !damaged) {
    if (typeof stored?.chapter !== 'string' || !stored.chapter) {
      damaged = true;
    } else if (stored.chapter === chapter) {
      if (typeof stored.together === 'boolean') {
        if (together) together.checked = stored.together;
      } else if (Object.hasOwn(stored, 'together')) damaged = true;
      const saved = stored.positions;
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
        damaged = true;
      } else {
        // Keep valid positions for alternatives currently outside the two panes.
        for (const [id, position] of Object.entries(saved)) {
          const editor = editors.find(field => field.dataset.comparisonText === id);
          const { top, start, end } = position ?? {};
          if (!Number.isFinite(top) || top < 0 || !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end) || start < 0 || end < start || (editor && end > editor.value.length)) {
            damaged = true;
            continue;
          }
          positions[id] = { top, start, end };
          if (!editor) continue;
          editor.setSelectionRange(start, end);
          if (start !== end) {
            restoredSelections.set(editor, { start, end });
            editor.addEventListener('input', () => restoredSelections.delete(editor), { once: true });
          }
          setScroll(editor, top);
        }
      }
    }
  }
  if (damaged) reportStorageFailure('comparison-read', storageKey, 'format');
  function saveComparisonPosition() {
    // A later successful read cannot make the initial default positions valid.
    if (restored === undefined) return;
    for (const editor of editors) {
      positions[editor.dataset.comparisonText] = {
        top: editor.scrollTop, start: editor.selectionStart, end: editor.selectionEnd
      };
    }
    savePosition('sessionStorage', storageKey,
      JSON.stringify({ chapter, positions, together: together?.checked ?? false }), 'comparison-write');
  }
  // Save while the warning is still visible, then capture the final position on exit.
  together?.addEventListener('change', saveComparisonPosition);
  comparison.addEventListener('focusout', saveComparisonPosition);
  window.addEventListener('pagehide', saveComparisonPosition);
  const scrollRange = editor => editor.scrollHeight - editor.clientHeight;
  for (const button of comparison.querySelectorAll('[data-copy-selection]')) {
    const source = button.closest('section').querySelector('[data-comparison-text]');
    const destination = editors.find(editor => editor !== source);
    button.hidden = false;
    button.addEventListener('click', () => {
      const text = selectedPassage(source, button);
      if (text === null) return;
      if (!text) {
        return selectionProblem(source, 'Select text to copy first.');
      }
      if (destination.value.length + text.length > destination.maxLength) {
        return selectionProblem(source, 'Select less text to fit the other version’s length limit.');
      }
      (destination.closest('label') || destination).before(passageStatus);
      if (!insertPassage(destination, destination.selectionEnd, text, passageStatus)) return;
      passageStatus.textContent = 'Selection copied. Save to keep the edit.';
    });
  }
  for (const editor of editors) {
    const other = editors.find(candidate => candidate !== editor);
    if (!together || !other) continue;
    editor.addEventListener('scroll', () => {
      const expected = expectedScroll.get(editor);
      expectedScroll.delete(editor);
      if (editor.scrollTop === expected) return;
      if (!together.checked || !scrollRange(editor)) return;
      const top = editor.scrollTop * scrollRange(other) / scrollRange(editor);
      if (Math.abs(other.scrollTop - top) <= 1) return;
      setScroll(other, top);
    });
  }
}

// Match chapterProse's paragraph and break rules. Leave the original separators
// in their slots, including blank lines and repeated breaks.
function sceneRanges(text) {
  const scenes = [];
  let start = 0;
  let current;
  let opening = true;
  for (const block of text.split(/(\n\s*\n)/)) {
    const from = start;
    start += block.length;
    if (!block.trim()) continue;
    // Saving and previewing trim the manuscript before parsing the opening block.
    const marker = /^(?:\*\s*){3}$/.test(opening ? block.trimStart() : block);
    opening = false;
    if (marker) {
      current = undefined;
      continue;
    }
    // A blank edge line would otherwise become part of the adjacent separator
    // after a swap, so the inverse move would no longer restore the same text.
    const to = start - (block.match(/\n[^\S\n]*$/)?.[0].length ?? 0);
    if (!current) {
      const leading = block.match(/^[^\S\n]*\n/)?.[0].length ?? 0;
      current = { from: from + leading, to, paragraphs: [] };
      scenes.push(current);
    } else current.to = to;
    current.paragraphs.push({ from, to });
  }
  return scenes;
}

function revealText(field, start, end = start) {
  // Chromium can move the caret without scrolling the textarea. Measure the
  // wrapped prefix at the same width without touching the text or undo stack.
  field.focus();
  field.setSelectionRange(start, end);
  const measure = field.cloneNode(false);
  measure.removeAttribute('id');
  measure.removeAttribute('name');
  measure.rows = 1;
  measure.value = field.value.slice(0, end);
  field.after(measure);
  try {
    field.scrollTop = measure.scrollHeight - field.clientHeight / 2;
  } finally {
    measure.remove();
  }
  field.scrollIntoView({ block: 'center' });
}

function bindSceneOrder(panel, editor) {
  if (!panel) return;
  const picker = panel.querySelector('select');
  const jump = panel.querySelector('[data-go-to-scene]');
  const earlier = panel.querySelector('[data-earlier]');
  const later = panel.querySelector('[data-later]');
  const undo = panel.querySelector('[data-undo]');
  const status = panel.querySelector('[role="status"]');
  const split = panel.querySelector('[data-split]');
  const join = panel.querySelector('[data-join]');
  const edits = [];
  let text;
  let ranges = [];
  const controls = () => {
    earlier.disabled = picker.selectedIndex <= 0;
    later.disabled = picker.selectedIndex < 0 || picker.selectedIndex >= ranges.length - 1;
    if (join) join.disabled = earlier.disabled;
    if (split) split.disabled = !ranges.length;
    undo.disabled = !edits.length;
    undo.textContent = 'Undo ' + (edits.at(-1)?.kind ?? 'move');
    picker.disabled = !ranges.length;
    if (jump) jump.disabled = picker.selectedIndex < 0;
  };
  function refresh(index) {
    text = editor.value;
    ranges = sceneRanges(text);
    const options = document.createDocumentFragment();
    for (const [i, scene] of ranges.entries()) {
      const label = text.slice(scene.from, Math.min(scene.to, scene.from + 48)).replace(/\s+/g, ' ');
      options.append(new Option((i + 1) + ' · ' + label, String(i)));
    }
    picker.replaceChildren(options);
    picker.selectedIndex = index ?? Math.max(0, ranges.findLastIndex(scene => scene.from <= editor.selectionStart));
    controls();
    status.textContent = ranges.length < 2 ? 'Place the cursor in a later paragraph to start a new scene.' : '';
  }
  function current() {
    if (editor.value === text) return true;
    edits.length = 0;
    refresh();
    status.textContent = 'The text changed. Select the scene again.';
    return false;
  }
  let editingScene = false;
  function replace(start, end, replacement, index, message, inverse) {
    const control = document.activeElement;
    const selection = [editor.selectionStart, editor.selectionEnd];
    // Native input still reaches the draft guard. Only suppress our own
    // panel reset during the synchronous command, never during keyboard Undo.
    editingScene = true;
    let applied;
    try {
      applied = replaceInHistory(editor, start, end, replacement, { preventScroll: true });
    } finally {
      editingScene = false;
    }
    document.querySelector('[data-scene-error]')?.remove();
    if (!applied) {
      if (editor.value === text) editor.setSelectionRange(...selection);
      else {
        edits.length = 0;
        refresh();
      }
      status.textContent = 'Could not verify the scene edit. Review the text before saving.';
      reportSessionFailure('scene', 'edit', status.textContent, editor);
      return;
    }
    if (inverse) edits.push(inverse);
    else edits.pop();
    refresh(index);
    editor.setSelectionRange(ranges[index].from, ranges[index].from);
    status.textContent = message + ' Scene ' + (index + 1) + ' of ' + ranges.length + '.';
    (control?.disabled ? picker : control)?.focus({ preventScroll: true });
  }
  function swap(from, to, reversing = false) {
    if (!current()) return;
    const left = ranges[Math.min(from, to)];
    const right = ranges[Math.max(from, to)];
    if (!left || !right) return;
    const replacement = text.slice(right.from, right.to) + text.slice(left.to, right.from) +
      text.slice(left.from, left.to);
    // At the beginning of a chapter the server trims indentation. Moving
    // indented literal stars there would silently turn prose into a break.
    if (!text.slice(0, left.from).trim() &&
        /^(?:\*\s*){3}$/.test(text.slice(right.from, right.paragraphs[0].to).trimStart())) {
      status.textContent = 'The opening stars would become a scene break. Edit that paragraph first.';
      return;
    }
    replace(left.from, right.to, replacement, to, reversing ? 'Move undone.' : 'Moved.',
      reversing ? null : { kind: 'move', from: to, to: from });
  }
  jump?.addEventListener('click', () => {
    if (!current()) return;
    const scene = ranges[picker.selectedIndex];
    if (!scene) return;
    revealText(editor, scene.from);
  });
  split?.addEventListener('click', () => {
    if (!current()) return;
    const cursor = editor.selectionStart;
    const index = ranges.findIndex(scene => scene.from <= cursor && cursor <= scene.to);
    const scene = ranges[index];
    const paragraph = scene?.paragraphs.find(p => p.from <= cursor && cursor <= p.to);
    if (!paragraph || paragraph === scene.paragraphs[0] || cursor !== editor.selectionEnd) {
      status.textContent = 'Place the cursor in a paragraph after the first in its scene.';
      return;
    }
    const marker = '***\n\n';
    if (text.length + marker.length > editor.maxLength) {
      status.textContent = 'This break would exceed the chapter length limit.';
      return;
    }
    const start = paragraph.from;
    replace(start, start, marker, index + 1, 'Scene split.',
      { kind: 'split', start, end: start + marker.length, original: '', index });
  });
  join?.addEventListener('click', () => {
    if (!current()) return;
    const index = picker.selectedIndex;
    if (index < 1) return;
    const start = ranges[index - 1].to;
    const end = ranges[index].from;
    replace(start, end, '\n\n', index - 1, 'Scenes joined.',
      { kind: 'join', start, end: start + 2, original: text.slice(start, end), index });
  });
  undo.addEventListener('click', () => {
    if (!current()) return;
    const edit = edits.at(-1);
    if (!edit) return;
    if (edit.kind === 'move') swap(edit.from, edit.to, true);
    else replace(edit.start, edit.end, edit.original, edit.index, 'Undone.');
  });
  controls();
  panel.hidden = false;
  panel.addEventListener('toggle', () => {
    if (!panel.open) return;
    if (editor.value !== text) edits.length = 0;
    refresh();
  });
  editor.addEventListener('input', () => {
    if (editingScene || text === undefined || editor.value === text) return;
    // The details toggle runs asynchronously. Never allow a selection
    // against old offsets while the panel is reopening.
    text = undefined;
    ranges = [];
    picker.replaceChildren();
    edits.length = 0;
    controls();
    panel.open = false;
  });
  picker.addEventListener('change', controls);
  earlier.addEventListener('click', () => swap(picker.selectedIndex, picker.selectedIndex - 1));
  later.addEventListener('click', () => swap(picker.selectedIndex, picker.selectedIndex + 1));
}

function bindEditor() {
  const fileInput = document.querySelector('[data-import]');
  if (!fileInput) return;
  const form = fileInput.form;
  const editor = form.elements.namedItem(fileInput.dataset.import);
  const status = form.querySelector('[data-file-status]');
  let isUnsavedCopy = form.matches('[data-unsaved-draft-copy], [data-unsaved-manuscript]');
  const fieldNames = editor.name === 'source'
    ? ['slug', 'title', 'synopsis', 'source']
    : ['slug', 'number', 'title', 'opening', 'illustration', 'body'];
  const fields = fieldNames.map(name => form.elements[name]);
  const value = field => field.type === 'checkbox' ? field.checked : field.value;
  const initialValues = fields.map(value);
  let saving = false;
  const changed = () => fields.some((field, index) => value(field) !== initialValues[index]);
  const { sync: syncGuard, remove, allowSubmit } = protectEditor(() => saving || isUnsavedCopy || changed());
  let pendingRead;
  const waitMessage = 'Wait for the file to load and review the text before saving.';
  const cancelImport = document.createElement('button');
  cancelImport.type = 'button';
  cancelImport.textContent = 'Cancel import';
  cancelImport.hidden = true;
  status.after(cancelImport);
  const finishRead = () => {
    pendingRead = undefined;
    cancelImport.hidden = true;
    const feedback = form.querySelector('[data-save-status]');
    if (feedback?.textContent === waitMessage) feedback.textContent = '';
  };
  cancelImport.addEventListener('click', () => {
    finishRead();
    fileInput.value = '';
    status.textContent = 'Import cancelled. Your text is unchanged.';
    editor.focus();
  });
  editor.addEventListener('input', () => {
    const result = form.querySelector('[data-copy-status]');
    if (result && result.dataset.copyStatus !== 'blocked') result.textContent = '';
  });
  let queueDraft;
  const saveChapter = async (intent, requestedBody) => {
    if (saving) return;
    const feedback = form.querySelector('[data-save-status]');
    feedback.setAttribute('role', 'status');
    if (pendingRead) {
      feedback.textContent = waitMessage;
      return;
    }
    const submittedChanges = changed();
    saving = true;
    syncGuard();
    document.querySelector('.notice[role="status"]')?.remove();
    const buttons = form.querySelectorAll('button[name="intent"]');
    const data = new URLSearchParams(new FormData(form));
    if (requestedBody !== undefined) data.set('body', requestedBody);
    const slug = data.get('slug');
    const saved = new URL(form.action);
    saved.searchParams.set('chapter', slug);
    const original = data.toString();
    // Coalesce explicit shortcuts only. A later keystroke is not permission
    // to save it, and a publish or conflict must never trigger a second write.
    let queuedBody, followUp;
    if (intent === 'draft' && !isUnsavedCopy) {
      queueDraft = () => {
        queuedBody = undefined;
        const snapshot = new URLSearchParams(new FormData(form));
        const body = snapshot.get('body');
        snapshot.set('body', data.get('body'));
        if (pendingRead || snapshot.toString() !== original || !form.checkValidity()) {
          feedback.textContent = 'Save again after the current request finishes.';
          return;
        }
        if (body !== data.get('body')) {
          queuedBody = body;
          feedback.textContent = 'Saving the next draft after this one...';
        }
      };
    }
    data.set('intent', intent);
    feedback.textContent = intent === 'publish' ? 'Publishing…' : 'Saving…';
    for (const button of buttons) button.disabled = true;
    let stage = 'request';
    const check = (message, reason, error) => {
      // The server may have committed a different revision, even if the author
      // undid their edit back to the original values while waiting for the reply.
      if (submittedChanges) isUnsavedCopy = true;
      const link = document.createElement('a');
      link.href = saved.href;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = 'Check the saved chapter in a new tab';
      feedback.replaceChildren(message + ' ', link);
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'button';
      copy.textContent = 'Copy chapter text';
      const result = document.createElement('span');
      result.setAttribute('role', 'status');
      result.dataset.copyStatus = '';
      copy.addEventListener('click', async () => {
        result.dataset.copyStatus = '';
        const text = editor.value;
        if (!text) {
          result.textContent = 'No chapter text to copy.';
          return;
        }
        copy.disabled = true;
        const focus = document.activeElement;
        const { selectionStart, selectionEnd } = editor;
        result.textContent = '';
        try {
          await navigator.clipboard.writeText(text);
          result.textContent = editor.value === text ? 'Chapter text copied.' : 'Earlier text copied. Copy again for the latest edits.';
        } catch {
          if (!copy.isConnected) return;
          // A late refusal must not select over typing or pull focus back from another field.
          if (document.activeElement !== focus || editor.value !== text ||
              editor.selectionStart !== selectionStart || editor.selectionEnd !== selectionEnd) {
            result.dataset.copyStatus = 'blocked';
            result.textContent = 'Copy blocked. Select the chapter text and use Copy.';
            return;
          }
          editor.focus();
          editor.select();
          result.textContent = 'Copy blocked. Use Copy on the selected text.';
        } finally {
          copy.disabled = false;
        }
      });
      feedback.append(copy, result);
      if (!reason) return;

      showSaveError(feedback, intent === 'publish' ? 'publish' : 'draft', reason, editor, error, stage);
    };
    try {
      const response = await fetch(form.action, {
        method: 'POST', mode: 'same-origin', body: data, cache: 'no-store',
        signal: AbortSignal.timeout(30000)
      });
      stage = 'response';
      const html = await response.text();
      stage = 'confirmation';
      const currentData = new URLSearchParams(new FormData(form));
      const edited = currentData.toString() !== original;
      currentData.set('body', data.get('body'));
      const expected = new URL(saved);
      expected.searchParams.set('status', intent);
      const confirmed = response.ok && response.redirected && response.url === expected.href;
      // Advance only an ordinary draft whose only later edit was typing.
      // Never adopt a revision from a conflict, a failed redirect or another writer.
      if (pendingRead || (edited && (!confirmed || intent !== 'draft' || isUnsavedCopy ||
          currentData.toString() !== original))) {
        check('You edited during the request. Your latest changes are still here. Check before saving again.',
          confirmed ? undefined : 'unconfirmed');
        return;
      }
      if (confirmed) {
        // Use the confirmed response directly. A second navigation can fail offline.
        const result = new DOMParser().parseFromString(html, 'text/html');
        const main = result.querySelector('main#main');
        const savedForm = main?.querySelector('[data-chapter-editor]');
        // Another tab can commit after our POST but before this redirected GET.
        // Match the same normalization as readForm before replacing the editor.
        const returned = savedForm && new FormData(savedForm);
        if (!returned || returned.get('slug') !== slug || !returned.get('revision') ||
            returned.get('revision') === data.get('revision') ||
            returned.get('title') !== data.get('title').trim() ||
            returned.get('number') !== String(Number(data.get('number'))) ||
            returned.get('opening') !== data.get('opening') ||
            returned.get('illustration') !== data.get('illustration') ||
            returned.get('body') !== data.get('body').replaceAll('\r\n', '\n').trim()) {
          check('The saved chapter could not be matched to this edit. Your text is still here.', 'mismatch');
          return;
        }
        if (edited || queuedBody !== undefined) {
          // Keep the live textarea and undo stack. A new draft now has a permanent address.
          if (!data.get('revision')) {
            history.replaceState(null, '', saved);
            form.elements.slug.readOnly = true;
          }
          form.elements.revision.value = returned.get('revision');
          // Keep the comparison baseline in sync with the confirmed revision,
          // including metadata saved while the author continued typing.
          fieldNames.forEach((name, index) => {
            initialValues[index] = value(savedForm.elements.namedItem(name));
          });
          followUp = queuedBody;
          feedback.textContent = changed()
            ? 'Draft saved. You edited during the request. Save again to keep the latest changes.'
            : 'Draft saved.';
          return;
        }
        const active = document.activeElement;
        const field = intent === 'draft' && fields.includes(active) ? active : null;
        const cursor = field && field.selectionStart != null
          ? [field.selectionStart, field.selectionEnd, field.selectionDirection, field.scrollTop] : null;
        const scroll = window.scrollY;
        history.replaceState(null, '', expected);
        document.querySelector('main#main').replaceWith(main);
        document.title = result.title;
        remove();
        window.removeEventListener('pageshow', syncGuard);
        bindStudio();
        if (field) {
          const next = savedForm.elements.namedItem(field.name);
          next.focus({ preventScroll: true });
          if (cursor) {
            const offset = field.value.length - field.value.trimStart().length;
            next.setSelectionRange(Math.max(0, cursor[0] - offset), Math.max(0, cursor[1] - offset), cursor[2]);
            next.scrollTop = cursor[3];
          }
          window.scrollTo(0, scroll);
          next.scrollIntoView({ block: 'nearest' });
        } else window.scrollTo(0, 0);
        return;
      }
      if (response.status === 409 && data.get('revision')) {
        const result = new DOMParser().parseFromString(html, 'text/html');
        const conflict = result.querySelector('[data-chapter-conflict]');
        const current = result.querySelector('[data-chapter-editor]');
        if (conflict && current?.elements.slug.value === slug && current.elements.revision.value) {
          document.querySelector('[data-discard-draft-copy]')?.closest('.notice')?.remove();
          document.querySelector('.notice[role="status"]')?.remove();
          form.closest('.studio-layout').before(conflict);
          conflict.querySelector('[data-discard-draft-copy]').addEventListener('submit', allowSubmit);
          form.elements.revision.value = current.elements.revision.value;
          form.querySelector('[value="publish"]')?.remove();
          form.querySelector('[value="draft"]').textContent = 'Save recovered draft';
          form.querySelector('[value="draft"]').removeAttribute('aria-keyshortcuts');
          isUnsavedCopy = true;
          syncGuard();
          feedback.textContent = 'Review the newer saved draft above before replacing it.';
          conflict.scrollIntoView();
          return;
        }
      }
      if (response.status === 400 && intent === 'publish' && !editor.value.trim()) {
        feedback.textContent = 'Add chapter text before publishing. Your edits are still here.';
        return;
      }
      check(response.status === 409 ? 'Chapter address already in use. Your edits are still here.' :
        'Save not confirmed. Your edits are still here. Check before retrying.',
        response.status === 409 ? 'conflict' : 'unconfirmed');
    } catch (error) {
      check('Connection interrupted. Your edits are still here. Check before retrying.', 'connection', error);
    } finally {
      queueDraft = undefined;
      saving = false;
      if (form.isConnected) syncGuard();
      for (const button of buttons) button.disabled = false;
      if (form.isConnected && followUp !== undefined) void saveChapter('draft', followUp);
    }
  };
  if (form.hasAttribute('data-chapter-editor')) {
    bindSceneOrder(form.querySelector('[data-scene-order]'), editor);
    const draft = form.querySelector('button[name="intent"][value="draft"]');
    // A previous version, alternative or conflict copy targets the current
    // draft. Resolve this again on keydown because a 409 adds the notice live.
    const copyNotice = () => document.querySelector('[data-discard-draft-copy]')?.closest('.notice');
    if (!copyNotice())
      draft.setAttribute('aria-keyshortcuts', 'Control+S Meta+S');
    // Ctrl/Cmd+S always requests a private draft, even from the Publish button.
    form.addEventListener('keydown', event => {
      // The recovery form targets the newer revision. Require deliberate
      // activation of its replacement button, including for keyboard users.
      const implicit = implicitSave(event);
      const shortcut = saveShortcut(event);
      if (!implicit && !shortcut) return;
      const notice = copyNotice();
      if (notice) {
        event.preventDefault();
        const explanation = notice.querySelector('h2, [role="status"]') ?? notice;
        explanation.tabIndex = -1;
        explanation.focus();
        return;
      }
      if (!shortcut) return;
      if (saving) queueDraft?.();
      else if (!draft.disabled) form.requestSubmit(draft);
    });
  }
  form.addEventListener('input', syncGuard);
  form.addEventListener('change', syncGuard);
  form.addEventListener('submit', event => {
    if (pendingRead && editor.name === 'source') {
      event.preventDefault();
      status.textContent = 'Wait for the files to load or cancel the import before continuing.';
      cancelImport.focus();
      return;
    }
    if (editor.name === 'body' && event.submitter?.value === 'publish') {
      const title = form.elements.namedItem('title');
      if (!title.value.trim()) {
        event.preventDefault();
        title.setCustomValidity('Add a title before publishing.');
        title.reportValidity();
        title.setCustomValidity('');
        return;
      }
    }
    if (form.hasAttribute('data-chapter-editor') && ['draft', 'publish'].includes(event.submitter?.value)) {
      event.preventDefault();
      saveChapter(event.submitter.value);
      return;
    }
    if (event.submitter?.formTarget !== '_blank') allowSubmit(event);
  });
  document.querySelector('[data-discard-draft-copy]')?.addEventListener('submit', allowSubmit);
  window.addEventListener('pageshow', syncGuard);
  syncGuard();
  fileInput.addEventListener('change', async () => {
    // Only the latest picker selection may update text, report a failure or block saving.
    finishRead();
    status.textContent = '';
    const files = Array.from(fileInput.files);
    if (!files.length) return;
    document.querySelector('[data-import-error]')?.remove();
    const current = () => pendingRead === files && fileInput.files.length === files.length &&
      files.every((file, index) => fileInput.files[index] === file);
    const rejectFile = message => {
      if (!current()) return;
      fileInput.value = '';
      status.textContent = message;
    };
    const initialText = editor.value;
    pendingRead = files;
    if (files.reduce((bytes, file) => bytes + file.size, 0) > Number(fileInput.dataset.maxFileBytes ?? 720000)) {
      rejectFile(files.length === 1 ? 'Choose a smaller text file.' : 'Choose fewer or smaller text files.');
      finishRead();
      return;
    }
    cancelImport.hidden = false;
    status.textContent = 'Loading manuscript…';
    try {
      let combine;
      if (files.length > 1) {
        const { combineManuscriptFiles, maxManuscriptChapters } = await import('/manuscript-import.mjs');
        if (!current()) return;
        if (files.length > maxManuscriptChapters) {
          rejectFile('Choose up to ' + maxManuscriptChapters + ' text files.');
          return;
        }
        combine = combineManuscriptFiles;
      }
      const buffers = await Promise.all(files.map(file => file.arrayBuffer()));
      if (!current()) return;
      let inputs;
      try {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        inputs = buffers.map(buffer => decoder.decode(buffer));
      } catch {
        rejectFile('Choose a UTF-8 text or Markdown file.');
        return;
      }
      let text = inputs[0];
      if (combine) {
        const plan = combine(inputs);
        if (plan.problem) {
          const file = files[plan.fileIndex];
          rejectFile(file ? file.name + ': ' + plan.problem : plan.problem);
          return;
        }
        text = plan.source;
      }
      if (editor.value !== initialText) {
        rejectFile('The editor changed while the file was loading. Choose the file again to import it.');
        return;
      }
      if (text.length > editor.maxLength || text.includes('\0')) {
        rejectFile('Choose a plain text or Markdown file up to ' + editor.maxLength.toLocaleString('en-US') + ' characters.');
        return;
      }
      if (initialText && text.replace(/\r\n?/g, '\n') !== initialText &&
          (isUnsavedCopy || initialText !== initialValues[fields.indexOf(editor)]) &&
          !window.confirm('Replace the unsaved text with the selected file contents?')) {
        rejectFile('Kept your unsaved text.');
        return;
      }
      editor.value = text;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      status.textContent = files.length === 1
        ? 'File loaded into the editor. Review it before saving or publishing.'
        : files.length + ' files loaded in chapter order. Review the text, then preview the chapters.';
    } catch (error) {
      if (!current()) return;
      rejectFile('The file could not be opened.');
      reportSessionFailure('import', 'read', 'Import failed. Check that the file is available, then choose it again.',
        fileInput, { causes: safeCauses(error), recovery: 'choose-file-again' });
    } finally {
      if (pendingRead === files) finishRead();
    }
  });
}

function bindOpening() {
  const openingComparison = document.querySelector('[data-opening-comparison]');
  if (!openingComparison) return;
  const { title, number, opening } = openingComparison.closest('form').elements;
  const headings = openingComparison.querySelectorAll('.opening-title');
  const editions = openingComparison.querySelectorAll('.edition');
  const choices = openingComparison.querySelectorAll('[data-choose-opening]');
  const updateChoice = () => {
    for (const choice of choices) {
      choice.setAttribute('aria-pressed', String(choice.dataset.chooseOpening === opening.value));
    }
  };
  const updateOpenings = () => {
    const chapterNumber = number.valueAsNumber;
    const validNumber = number.validity.valid && Number.isInteger(chapterNumber);
    const edition = validNumber ? (chapterNumber === 0 ? 'Prologue' : `Chapter ${chapterNumber}`) : 'Chapter';
    for (const heading of headings) heading.textContent = title.value.trim() || 'Chapter title';
    for (const label of editions) label.textContent = edition;
  };
  title.addEventListener('input', updateOpenings);
  number.addEventListener('input', updateOpenings);
  openingComparison.addEventListener('toggle', updateOpenings);
  opening.addEventListener('change', updateChoice);
  updateChoice();
  for (const choice of choices) {
    choice.addEventListener('click', () => {
      opening.value = choice.dataset.chooseOpening;
      opening.dispatchEvent(new Event('change', { bubbles: true }));
    });
    choice.hidden = false;
  }
}

const sourceSearch = document.querySelector('[data-source-search]');
if (sourceSearch) {
  const input = sourceSearch.querySelector('input');
  const status = sourceSearch.querySelector('[role=status]');
  const next = sourceSearch.querySelector('button');
  const sources = Array.from(document.querySelectorAll('[data-source-list] > li'), row => ({
    row,
    headings: Array.from(row.querySelectorAll('strong, summary'), node => node.textContent),
    fields: Array.from(row.querySelectorAll('textarea[readonly]'))
  }));
  // Keep one cursor, even if a short query appears thousands of times.
  let fields = [];
  let pattern;
  let index = 0;
  function filterSources() {
    const query = input.value.trim();
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = new RegExp(literal, 'iu');
    pattern = new RegExp(literal, 'giu');
    fields = [];
    index = 0;
    let count = 0;
    for (const source of sources) {
      const passages = query ? source.fields.filter(field => matches.test(field.value)) : [];
      source.row.hidden = !!query && !passages.length && !source.headings.some(text => matches.test(text));
      if (!source.row.hidden) count++;
      fields.push(...passages);
    }
    next.disabled = !fields.length;
    status.textContent = !count ? 'No matching sources. Clear the search to see all documents.'
      : count + ' of ' + sources.length + ' sources' + (fields.length ? ' · Press Enter to jump to the next passage.' : '');
  }
  function nextPassage() {
    if (!fields.length) return;
    let match = pattern.exec(fields[index].value);
    if (!match) {
      index = (index + 1) % fields.length;
      pattern.lastIndex = 0;
      match = pattern.exec(fields[index].value);
    }
    const field = fields[index];
    for (let section = field.closest('details'); section; section = section.parentElement.closest('details')) {
      section.open = true;
    }
    revealText(field, match.index, pattern.lastIndex);
  }
  input.addEventListener('input', filterSources);
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) nextPassage();
  });
  next.addEventListener('click', nextPassage);
  sourceSearch.hidden = false;
  filterSources();
}

const normalizeSearch = value => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

function enableShelfSearch(shelf) {
  const lists = [...shelf.querySelectorAll('.novel-shelf')];
  const links = lists.flatMap(list => [...list.querySelectorAll('li > a')]);
  const controls = shelf.querySelector('[data-shelf-search]');
  if (!controls || !links.length) return;
  const search = controls.querySelector('input');
  const status = controls.querySelector('[role="status"]');
  const drafts = controls.dataset.shelfSearch === 'drafts';
  const heading = list => list.previousElementSibling?.matches('h2') ? list.previousElementSibling : null;
  controls.hidden = false;

  // Search displayed metadata only. Damaged and inaccessible copies stay visible.
  const entries = links.map(link => ({
    link, row: link.parentElement,
    label: normalizeSearch([...link.parentElement.querySelectorAll('strong,.shelf-meta')]
      .map(part => part.textContent).join(' '))
  }));
  const filter = () => {
    const query = normalizeSearch(search.value);
    let count = 0;
    for (const { row, label } of entries) {
      row.hidden = !label.includes(query);
      if (!row.hidden) count++;
    }
    for (const list of lists) {
      list.hidden = !list.querySelector('li:not([hidden])');
      const title = heading(list);
      if (title) title.hidden = list.hidden;
    }
    status.textContent = !query ? '' : count ? count + ' of ' + entries.length :
      drafts ? 'No matching drafts.' : 'No matching books.';
  };
  search.addEventListener('input', filter);
  window.addEventListener('pageshow', filter);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() !== 'f') return;
      event.preventDefault();
      search.focus();
      search.select();
    } else if (event.target === search && event.key === 'Escape') {
      event.preventDefault();
      search.value = '';
      filter();
    } else if (event.target === search && event.key === 'Enter' && normalizeSearch(search.value)) {
      event.preventDefault();
      entries.find(entry => !entry.row.hidden)?.link.click();
    }
  });
}
const localShelf = document.querySelector('.local-shelf');
if (localShelf) enableShelfSearch(localShelf);

const chapterIndex = document.querySelector('[data-chapter-index]');
function enableChapterSearch(list, controls, status, describe) {
  if (!list) return;
  const search = controls.querySelector('input');
  const normalize = normalizeSearch;
  const entries = Array.from(list.children, row => ({
    row, label: normalize(describe(row)),
    versions: row.querySelector('[data-chapter-versions]'),
    names: Array.from(row.querySelectorAll('[data-version-name]'), node => normalize(node.textContent))
  }));
  const filter = () => {
    const query = normalize(search.value);
    const chapterNumber = /^\d+$/.test(query) ? String(Number(query)) : null;
    let matches = 0;
    for (const { row, label, versions, names } of entries) {
      const versionMatch = Boolean(query) && names.some(name => chapterNumber === null ? name.includes(query) : name === query);
      row.hidden = !versionMatch && (chapterNumber === null ? !label.includes(query) : row.dataset.chapterNumber !== chapterNumber);
      if (versionMatch && !versions.open) {
        versions.open = true;
        versions.dataset.openedBySearch = '';
      } else if (!versionMatch && versions?.hasAttribute('data-opened-by-search')) {
        versions.open = false;
        delete versions.dataset.openedBySearch;
      }
      if (!row.hidden) matches++;
    }
    list.hidden = matches === 0;
    status.textContent = query ? (matches === 0 ? 'No matching chapters.' : `${matches} of ${entries.length} chapters shown.`) : '';
  };
  search.addEventListener('input', filter);
  filter();
  controls.hidden = false;
}
enableChapterSearch(chapterIndex, document.querySelector('[data-index-search]'), document.querySelector('[data-index-status]'),
  row => Array.from(row.querySelector('.index-entry').children, part => part.textContent).join(' '));
function bindStudio() {
  bindEditor();
  bindOpening();
  bindStudioList();
  enableChapterSearch(document.querySelector('[data-studio-chapter-list]'), document.querySelector('[data-studio-chapter-search]'),
    document.querySelector('[data-studio-chapter-status]'), row => row.firstElementChild.textContent);
}

// Position updates can run on every scroll. Keep trying after a failure, but
// report once per page without recording chapter names, keys or browser errors.

function reportStorageFailure(action, key = '', cause) {
  const identity = action + ':' + key;
  if (storageFailures.has(identity)) return;
  storageFailures.add(identity);
  if (document.querySelector('[data-storage-error]')?.dataset.storageError === action) return;
  const message = {
    read: 'Booksite could not load your reading position or preferences. Unreadable settings will not be overwritten.',
    write: 'Your reading position or preferences may not be saved.',
    'comparison-read': cause === 'format'
      ? 'Booksite could not restore every saved comparison position. Reselect the passage to save a new position.'
      : 'Booksite could not read your comparison position. Save your edits, then reopen the comparison to restore it.',
    'comparison-write': 'Your comparison position and linked scrolling may not be saved.'
  }[action];
  reportSessionFailure('storage', action, cause === 'format' ? message : message + ' Check browser storage and free space.', null,
    cause ? { cause } : {});
}

function reportSessionFailure(category, action, message, target, details = {}) {
  const attribute = 'data-' + category + '-error';
  document.querySelector('[' + attribute + ']')?.remove();
  const id = Array.from(crypto.getRandomValues(new Uint8Array(6)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const record = { utc: new Date().toISOString(), id, action, ...details };
  const detail = document.createElement('small');
  const key = 'booksite-last-' + category + '-error';
  const encoded = JSON.stringify(record);
  try {
    sessionStorage.setItem(key, encoded);
    if (sessionStorage.getItem(key) !== encoded) record.logFailure = 'readback';
  } catch {
    record.logFailure = 'storage';
  }
  console.error('Booksite ' + category, JSON.stringify(record));
  detail.textContent = record.logFailure ? 'Session log unavailable. Console reference ' + id : 'Reference ' + id;
  const panel = document.createElement('div');
  panel.setAttribute(attribute, category === 'storage' ? action : '');
  panel.setAttribute('role', 'alert');
  const heading = document.createElement('strong');
  heading.textContent = 'ERROR';
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'button';
  dismiss.textContent = 'Dismiss';
  bindDismiss(dismiss, restore => {
    panel.remove();
    if (restore) target?.focus();
  });
  panel.append(heading, message, detail, dismiss);
  document.body.append(panel);
  return dismiss;
}
const prefs = {
  get(key) {
    return readPosition('localStorage', key, 'read');
  },
  set(key, value) {
    savePosition('localStorage', key, value, 'write');
  }
};
function bindStudioList() {
  const studioChapterList = document.querySelector('[data-studio-chapter-list]');
  if (!studioChapterList) return;
  const key = 'booksite-studio-chapter:' + location.pathname;
  const current = studioChapterList.querySelector('[aria-current="page"]');
  if (current) {
    prefs.set(key, current.parentElement.dataset.studioChapter);
  } else {
    const resume = document.querySelector('[data-resume-studio]');
    const savedChapter = prefs.get(key);
    const savedRow = [...studioChapterList.children].find(row => row.dataset.studioChapter === savedChapter);
    if (resume && savedRow) {
      const link = savedRow.firstElementChild;
      resume.href = link.getAttribute('href');
      resume.textContent = 'Resume ' + link.textContent;
      resume.hidden = false;
    }
  }
}
bindStudio();
// Use the existing reader preference everywhere, including the offline shelf.
const theme = document.querySelector('[data-reading-theme]') ?? document.querySelector('[data-app-theme]');
const deviceTheme = matchMedia('(prefers-color-scheme: dark)');
function applyTheme(value) {
  const mode = ['paper', 'ink'].includes(value) ? value : 'device';
  if (mode === 'device') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  if (theme) theme.value = mode;
  const tint = document.querySelector('meta[name="theme-color"]');
  if (tint) tint.content = getComputedStyle(document.documentElement).getPropertyValue('--page').trim();
}
applyTheme(prefs.get('sdh-theme'));
if (theme) {
  theme.hidden = false;
  theme.addEventListener('change', () => {
    applyTheme(theme.value);
    prefs.set('sdh-theme', theme.value);
  });
  deviceTheme.addEventListener('change', () => applyTheme(theme.value));
  window.addEventListener('storage', event => {
    if (event.key === 'sdh-theme' || event.key === null) applyTheme(prefs.get('sdh-theme'));
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) applyTheme(prefs.get('sdh-theme'));
  });
}
// Keep the library shortcut global. A novel's own index can also resume
// its previous passage after another book (or another download) was opened.
const readingKey = book => 'sdh-reading-position:' + book;
const chapterBook = chapter => chapter.includes('/') ? chapter.split('/')[0] : '';
const homeResume = document.querySelector('[data-resume]');
const indexResume = document.querySelector('[data-index-resume]');
const passageFragment = passage => /^passage-[0-9a-f]{12}-[1-9][0-9]{0,5}$/.test(passage) ? '#' + passage : '';
const resume = indexResume ?? homeResume;
if (resume) {
  const entries = indexResume ? new Map(Array.from(chapterIndex.children, row => {
    const link = row.firstElementChild;
    return [link.getAttribute('href'), link];
  })) : null;
  const publishedSlugs = homeResume ? new Set(homeResume.dataset.resume.split(' ')) : null;
  const bookKey = indexResume && readingKey(location.pathname.match(/^\/novels\/([^/]+)/)?.[1] ?? '');
  let displayedEntry;
  const syncResume = () => {
    let lastChapter = prefs.get('sdh-last-chapter');
    const previousBook = bookKey && lastChapter && readingKey(chapterBook(lastChapter)) !== bookKey;
    const [savedChapter, savedPassage] = (prefs.get(previousBook ? bookKey : 'sdh-reading-position') || '').split('#');
    if (previousBook) lastChapter = savedChapter;
    const lastChapterUrl = lastChapter?.includes('/') ?
      '/novels/' + lastChapter.replace('/', '/read/') : '/read/' + lastChapter;
    const indexEntry = entries?.get(lastChapterUrl);
    if (!indexEntry && !publishedSlugs?.has(lastChapter)) {
      resume.hidden = true;
      resume.removeAttribute('href');
      return;
    }
    resume.href = lastChapterUrl + (savedChapter === lastChapter ? passageFragment(savedPassage) : '');
    if (indexEntry && indexEntry !== displayedEntry) {
      indexResume.querySelector('[data-resume-title]').textContent = indexEntry.querySelector('.index-entry strong').textContent;
      indexResume.querySelector('.folio-mark').replaceWith(indexEntry.querySelector('.folio-mark').cloneNode(true));
      displayedEntry = indexEntry;
    }
    resume.hidden = false;
  };
  syncResume();
  window.addEventListener('pageshow', event => { if (event.persisted) syncResume(); });
  window.addEventListener('storage', event => {
    if (event.key === null || event.key === 'sdh-last-chapter' || event.key === 'sdh-reading-position' || event.key === bookKey) syncResume();
  });
}
const publishedReader = document.querySelector('[data-reader]');
if (publishedReader) {
  const chapter = publishedReader.dataset.chapter;
  const bookKey = readingKey(chapterBook(chapter));
  const latest = prefs.get('sdh-reading-position');
  // Upgrade an existing single bookmark before another book replaces it.
  const last = prefs.get('sdh-last-chapter');
  if (last && last.length <= 256 && chapterBook(last) !== chapterBook(chapter)) {
    const oldKey = readingKey(chapterBook(last));
    if (!prefs.get(oldKey)) prefs.set(oldKey, latest?.startsWith(last + '#') ? latest : last);
  }
  const saved = latest?.startsWith(chapter + '#') ? latest : prefs.get(bookKey);
  const [savedChapter, savedPassage, savedFingerprint] = (saved || '').split('#');
  const savedFragment = passageFragment(savedPassage);
  prefs.set('sdh-last-chapter', chapter);
  prefs.set(bookKey, savedChapter === chapter ? saved : chapter);
  const passages = publishedReader.querySelectorAll('.prose p[id]');
  let previous;
  let jumpScrollY;
  const remember = passage => {
    previous = passage?.id || '';
    const position = `${chapter}#${previous}#${passage?.dataset.passage || ''}`;
    prefs.set(bookKey, position);
    prefs.set('sdh-reading-position', position);
  };
  const rememberJump = () => {
    const passage = document.getElementById(location.hash.slice(1));
    if (!passage?.matches('.prose p[data-passage]') || !publishedReader.contains(passage)) return;
    // Fragment navigation can stop short of the target or perform no scroll.
    // Keep the explicit passage until the reader moves again.
    jumpScrollY = window.scrollY;
    remember(passage);
  };
  window.addEventListener('pageshow', event => {
    if (!event.persisted) {
      rememberJump();
      return;
    }
    prefs.set('sdh-last-chapter', chapter);
    // Back/Forward can restore a scroll position that has moved beyond the URL fragment.
    jumpScrollY = window.scrollY;
    remember(document.getElementById(previous || ''));
  });
  window.addEventListener('hashchange', rememberJump);
  // Reflow can scroll a short chapter without a reader changing passages.
  // Resume tracking on the first scroll away from the new layout position.
  window.addEventListener('resize', () => { jumpScrollY = window.scrollY; });
  // Old exact anchors still belong to their original revision. Only the
  // reader's own bookmark can move to a uniquely matching published passage.
  if (savedChapter === chapter && savedFragment && location.hash === savedFragment &&
      !document.getElementById(savedPassage)) {
    const matches = /^[a-f0-9]{32}$/.test(savedFingerprint) ?
      Array.from(passages).filter(passage => passage.dataset.passage === savedFingerprint) : [];
    if (matches.length === 1) {
      const passage = matches[0];
      history.replaceState(history.state, '', '#' + passage.id);
      remember(passage);
      requestAnimationFrame(() => {
        passage.scrollIntoView({ block: 'start' });
        rememberJump();
      });
    } else remember();
  }
  let scheduled = false;
  window.addEventListener('scroll', () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (window.scrollY === jumpScrollY) return;
      jumpScrollY = undefined;
      // Find the last passage to reach the top without measuring every paragraph.
      let start = 0, end = passages.length;
      while (start < end) {
        const middle = Math.floor((start + end) / 2);
        if (passages[middle].getBoundingClientRect().top <= 16) start = middle + 1;
        else end = middle;
      }
      const passage = passages[start - 1];
      if ((passage?.id || '') !== previous) remember(passage);
    });
  }, { passive: true });
}
const reader = document.querySelector('[data-reader], [data-reading-preview]');
if (reader) {
  const sizes = ['regular', 'large', 'largest'];
  const size = reader.querySelector('[data-text-size]');
  const savedSize = prefs.get('sdh-size');
  size.value = sizes.includes(savedSize) ? savedSize : sizes[0];
  reader.dataset.size = size.value;
  size.addEventListener('change', () => {
    reader.dataset.size = size.value;
    prefs.set('sdh-size', size.value);
  });
  size.closest('.reading-controls').hidden = false;
}

const previewZip = document.querySelector('#preview-zip');
if (previewZip && window.crypto?.subtle) {
  const result = document.querySelector('#preview-result');
  document.querySelector('#preview-check').hidden = false;
  let selection = 0;
  let verificationAlert;
  function rejectPreview(stage, message, error) {
    result.textContent = message;
    const dismiss = reportSessionFailure('install', 'verify-preview',
      error ? 'Verification failed. Check the SHA-256 manually before opening the file.'
        : 'Verification failed. Do not open this file. Download a fresh copy and check again.',
      previewZip, { stage, causes: safeCauses(error),
        build: typeof booksiteClientBuild === 'string' ? booksiteClientBuild : 'unknown',
        postcondition: error ? 'unconfirmed' : 'rejected',
        recovery: error ? 'manual-hash' : 'download-again' });
    verificationAlert = dismiss.parentElement;
  }
  previewZip.addEventListener('change', async () => {
    const current = ++selection;
    verificationAlert?.remove();
    const file = previewZip.files[0];
    result.textContent = '';
    if (!file) return;
    if (file.size !== Number(previewZip.dataset.archiveBytes)) {
      rejectPreview('size', 'Wrong size for this preview. Do not open the ZIP.');
      return;
    }
    result.textContent = 'Checking ZIP…';
    let stage = 'read';
    try {
      const bytes = await file.arrayBuffer();
      if (current !== selection) return;
      stage = 'hash';
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      if (current !== selection) return;
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      if (hash === document.querySelector('#preview-digest').textContent) {
        result.textContent = 'ZIP verified. The file matches this Windows preview.';
      } else {
        rejectPreview('digest', 'The file does not match this preview. Do not open the ZIP.');
      }
    } catch (error) {
      if (current === selection) rejectPreview(stage, 'Could not check the file. Verify the hash manually before opening it.', error);
    }
  });
}

const installButton = document.querySelector('[data-install-app]');
if (installButton) {
  let installPrompt;
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
    installButton.hidden = false;
  });
  installButton.addEventListener('click', async () => {
    const instructions = document.querySelector('[data-install-instructions]');
    const lostFocus = () => document.activeElement === installButton || document.activeElement === document.body;
    const prompt = installPrompt;
    installPrompt = undefined;
    installButton.hidden = true;
    try {
      await prompt.prompt();
      if (lostFocus()) instructions?.focus();
    } catch (error) {
      const dismiss = reportSessionFailure('install', 'install',
        'Booksite could not confirm installation. Check your apps before retrying from the browser menu.',
        instructions, { stage: 'prompt', causes: safeCauses(error),
          build: typeof booksiteClientBuild === 'string' ? booksiteClientBuild : 'unknown',
          postcondition: 'unconfirmed', rollback: 'not-attempted', recovery: 'browser-menu' });
      if (lostFocus()) dismiss.focus();
    }
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = undefined;
    installButton.hidden = true;
  });
}
