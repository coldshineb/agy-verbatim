(() => {
  const VERSION = '1.0.0';
  if (window.__agyVerbatimMic?.version === VERSION) return;

  try { window.__agyVerbatimMic?.dispose?.(); } catch {}
  try { document.querySelectorAll('.agy-vm-toast, .agy-vm-live').forEach(el => el.remove()); } catch {}

  let verbatimLockEnabled = typeof window.__agyVerbatimMicInitialEnabled === 'boolean'
    ? window.__agyVerbatimMicInitialEnabled
    : true;
  const hookedEditors = new WeakSet();
  const editorCleanups = [];
  const sessionResetters = [];

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function notifyHost(payload) {
    try {
      if (typeof window.__agyVerbatimMicHost === 'function') {
        window.__agyVerbatimMicHost(JSON.stringify(payload));
      }
    } catch {}
  }

  function getAudioPhaseFromButton(btn) {
    if (!btn || btn.dataset?.agyVerbatimMic) return null;
    const fk = Object.keys(btn).find(k => k.startsWith('__reactFiber$'));
    let node = fk ? btn[fk] : null;
    for (let i = 0; i < 12 && node; i++) {
      const phase = node.memoizedProps?.audioPhase;
      if (typeof phase === 'string') return phase;
      node = node.return;
    }
    return null;
  }

  function findMicButton(scope) {
    if (!scope) return null;
    const buttons = scope.querySelectorAll('button');
    for (const btn of buttons) {
      if (btn.dataset?.agyVerbatimMic) continue;
      if (btn.getAttribute('data-testid') === 'voice-start-button') continue;
      const aria = (btn.getAttribute('aria-label') || btn.title || '').toLowerCase();
      if (aria.includes('语音备忘') || aria.includes('录制') || aria.includes('stop') || aria.includes('record') || aria.includes('dictat') || aria.includes('mic')) {
        return btn;
      }
    }
    for (const btn of buttons) {
      if (btn.dataset?.agyVerbatimMic) continue;
      if (btn.getAttribute('data-testid') === 'voice-start-button') continue;
      if (getAudioPhaseFromButton(btn) !== null) {
        const cls = typeof btn.className === 'string' ? btn.className : '';
        if (cls.includes('rounded-full') && cls.includes('w-7')) return btn;
      }
    }
    return null;
  }

  function getAudioPhase(scope) {
    if (!scope) return null;
    const buttons = scope.querySelectorAll('button');
    for (const btn of buttons) {
      const phase = getAudioPhaseFromButton(btn);
      if (phase !== null) return phase;
    }
    for (const btn of buttons) {
      if (btn.dataset?.agyVerbatimMic) continue;
      const cls = typeof btn.className === 'string' ? btn.className : '';
      if (cls.includes('bg-red-500')) return 'recording';
    }
    return null;
  }

  function getComposerScope(el) {
    if (!el) return null;
    const box = el.closest?.('[data-testid="agent-input-box"]')
      || el.closest?.('.surface-composer-card')
      || el.closest?.('[data-agent-composer-root]')
      || el.closest?.('form');
    if (box && getAudioPhase(box) !== null) return box;
    let cur = el;
    for (let i = 0; i < 8 && cur && cur !== document.body; i++) {
      if (cur.querySelector?.('button') && getAudioPhase(cur) !== null) return cur;
      cur = cur.parentElement;
    }
    return box || el.parentElement?.parentElement || el;
  }

  function findLexicalElement(root) {
    if (!root) return null;
    if (root.__lexicalEditor) return root;
    const child = root.querySelector('[contenteditable="true"]');
    if (child?.__lexicalEditor) return child;
    return null;
  }

  function readEditorInfo(rootNode) {
    let text = '';
    let hasMention = false;
    let hasDraft = false;

    function walk(node) {
      if (!node) return;
      const t = node.type;
      if (t === 'dictation-draft-text' || t === 'ghost-text') {
        hasDraft = true;
      }
      if (t === 'contextScopeItemMention' || t === 'beautifulMention' || t === 'mention') {
        hasMention = true;
      }
      if (t === 'linebreak') {
        text += '\n';
        return;
      }
      if (t === 'tab') {
        text += '\t';
        return;
      }
      if (typeof node.text === 'string') {
        text += node.text;
        return;
      }
      if (Array.isArray(node.children)) {
        for (let i = 0; i < node.children.length; i++) {
          if (t === 'root' && i > 0) text += '\n';
          walk(node.children[i]);
        }
      }
    }

    walk(rootNode);
    return { text, hasMention, hasDraft };
  }

  // Official Lexical zero-blink atomic draft -> TextNode replacement (~1.9ms, discrete commit, zero selectAll, zero gray flash).
  function convertDraftNodesAtomically(editor, sourceState) {
    try {
      const TextKlass = editor?._nodes?.get?.('text')?.klass;
      if (!TextKlass || typeof editor.setEditorState !== 'function' || typeof editor.update !== 'function') {
        return { ok: false, err: 'missing_api' };
      }
      editor.setEditorState(sourceState);
      let replaced = 0;
      let lastRep = null;
      editor.update(() => {
        const nm = editor._pendingEditorState?._nodeMap;
        if (!nm) return;
        for (const [, n] of Array.from(nm.entries())) {
          if (n && (n.__type === 'dictation-draft-text' || n.__type === 'ghost-text')) {
            const txt = typeof n.__text === 'string' ? n.__text : '';
            const rep = new TextKlass(txt);
            n.replace(rep);
            lastRep = rep;
            replaced++;
          }
        }
        if (lastRep && typeof lastRep.selectEnd === 'function') {
          try { lastRep.selectEnd(); } catch {}
        }
      }, { discrete: true });
      return { ok: true, replaced };
    } catch (err) {
      return { ok: false, err: String(err?.message || err) };
    }
  }

  // Last-resort fallback if atomic conversion fails or encounters ghost-text
  async function replaceComposerTextFallback(lexEl, fullText) {
    if (!lexEl) return false;
    try {
      lexEl.focus();
      await sleep(25);
      document.execCommand('selectAll', false);
      await sleep(25);
      if (fullText) {
        const sel = window.getSelection();
        if (lexEl.textContent && (!sel || sel.toString().length === 0)) {
          document.execCommand('selectAll', false);
          await sleep(20);
        }
        return Boolean(document.execCommand('insertText', false, fullText));
      }
      lexEl.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Backspace',
        code: 'Backspace',
        keyCode: 8,
        which: 8,
        bubbles: true,
        cancelable: true
      }));
      return true;
    } catch {
      return false;
    }
  }

  // Styles (subtle native-matching toggle pill, zero ugly black floating toasts)
  const STYLE_ID = 'agy-verbatim-mic-style';
  function ensureStyles() {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      document.head.appendChild(style);
    }
    style.textContent = `
      .agy-vm-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        height: 24px;
        padding: 0 7px;
        border-radius: 999px;
        border: 1px solid rgba(16, 185, 129, 0.36);
        background: rgba(16, 185, 129, 0.1);
        color: #10b981;
        font-size: 11px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        transition: background 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.2s;
        user-select: none;
        flex-shrink: 0;
      }
      .agy-vm-btn:hover {
        background: rgba(16, 185, 129, 0.18);
      }
      .agy-vm-btn.off {
        border-color: rgba(128, 128, 128, 0.24);
        background: transparent;
        color: inherit;
        opacity: 0.6;
      }
      .agy-vm-btn.off:hover {
        opacity: 0.9;
        background: rgba(128, 128, 128, 0.1);
      }
      .agy-vm-btn.capturing {
        border-color: #10b981;
        background: #10b981;
        color: #fff;
      }
      .agy-vm-btn.locked-flash {
        box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.45);
      }
      [contenteditable="true"].agy-vm-solid * {
        opacity: 1 !important;
      }
    `;
  }

  let flashTimer = null;
  function pulseLockedFeedback() {
    const buttons = document.querySelectorAll('[data-agy-verbatim-mic="1"]');
    for (const btn of buttons) btn.classList.add('locked-flash');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      document.querySelectorAll('[data-agy-verbatim-mic="1"]').forEach(b => b.classList.remove('locked-flash'));
    }, 450);
  }

  const debugEvents = [];
  function pushDebug(type, detail) {
    debugEvents.push({ ts: Date.now(), type, detail });
    if (debugEvents.length > 80) debugEvents.shift();
  }

  let isCapturingDraft = false;
  function updateAllButtons() {
    const buttons = document.querySelectorAll('[data-agy-verbatim-mic="1"]');
    for (const btn of buttons) {
      if (btn.classList.contains('off') !== !verbatimLockEnabled) {
        btn.classList.toggle('off', !verbatimLockEnabled);
      }
      const cap = Boolean(verbatimLockEnabled && isCapturingDraft);
      if (btn.classList.contains('capturing') !== cap) {
        btn.classList.toggle('capturing', cap);
      }
      const label = btn.querySelector('.agy-vm-label');
      const nextText = verbatimLockEnabled ? (cap ? '锁定中' : '原声') : '总结';
      if (label && label.textContent !== nextText) label.textContent = nextText;
      const nextTitle = verbatimLockEnabled
        ? 'Verbatim Lock 已开启：保留内置录音预览原文（点击切回官方总结）'
        : 'Verbatim Lock 已关闭：允许官方总结改写（点击开启原声锁定）';
      if (btn.title !== nextTitle) btn.title = nextTitle;
    }
  }

  function resetAllSessions(reason) {
    isCapturingDraft = false;
    for (const fn of sessionResetters) {
      try { fn(reason); } catch {}
    }
    updateAllButtons();
  }

  function setEnabled(next, notify = false) {
    verbatimLockEnabled = Boolean(next);
    resetAllSessions(verbatimLockEnabled ? 'enable' : 'disable');
    if (notify) {
      notifyHost({ type: 'mode_changed', enabled: verbatimLockEnabled });
    }
  }

  function hookLexicalEditor(inputRoot) {
    const lexEl = findLexicalElement(inputRoot);
    const editor = lexEl?.__lexicalEditor;
    if (!editor || typeof editor.registerUpdateListener !== 'function') return;
    if (hookedEditors.has(editor)) return;
    hookedEditors.add(editor);

    const scope = getComposerScope(inputRoot);

    let wasRecording = false;
    let capturedRaw = '';
    let capturedState = null;
    let capturedHasDraft = false;
    let capturedHasMention = false;
    let stopClickedAt = 0;
    let guardExpected = '';
    let guardState = null;
    let guardHasDraft = false;
    let guardHasMention = false;
    let guardUntil = 0;
    let lastRewrittenLen = 0;
    let reportedThisSession = false;
    let isRestoring = false;
    let phaseTimer = null;

    function resetSession(reason) {
      wasRecording = false;
      capturedRaw = '';
      capturedState = null;
      capturedHasDraft = false;
      capturedHasMention = false;
      stopClickedAt = 0;
      guardExpected = '';
      guardState = null;
      guardHasDraft = false;
      guardHasMention = false;
      guardUntil = 0;
      lastRewrittenLen = 0;
      reportedThisSession = false;
      try { lexEl.classList.remove('agy-vm-solid'); } catch {}
      pushDebug('reset', { reason });
    }
    sessionResetters.push(resetSession);

    function currentSnapshot(editorState) {
      try {
        const es = editorState || editor.getEditorState();
        const info = readEditorInfo(es.toJSON()?.root);
        return { es, ...info };
      } catch {
        return { es: null, text: '', hasMention: false, hasDraft: false };
      }
    }

    function armGuard(reason, snap) {
      if (!capturedRaw) {
        wasRecording = false;
        isCapturingDraft = false;
        updateAllButtons();
        return;
      }
      if (!capturedState && (capturedHasMention || snap.hasMention)) {
        pushDebug('skip_mention', { reason });
        resetSession('skip_mention');
        isCapturingDraft = false;
        updateAllButtons();
        return;
      }
      guardExpected = capturedRaw;
      guardState = capturedState;
      guardHasDraft = capturedHasDraft;
      guardHasMention = capturedHasMention || snap.hasMention;
      guardUntil = Date.now() + 8000;
      lastRewrittenLen = snap.text.length;
      reportedThisSession = false;
      wasRecording = false;
      isCapturingDraft = false;
      updateAllButtons();
      pushDebug('arm_guard', {
        reason,
        expectedLen: guardExpected.length,
        currentLen: snap.text.length,
        useSetState: Boolean(guardState),
        hadDraft: guardHasDraft
      });

      if (snap.text && snap.text !== guardExpected) {
        queueMicrotask(() => void restoreExpected(reason));
      } else if (reason === 'phase_idle' && snap.hasDraft && !guardHasMention) {
        queueMicrotask(() => void restoreExpected('finalize_stuck_draft'));
      }
    }

    async function restoreExpected(reason) {
      if (isRestoring || !guardExpected || !verbatimLockEnabled) return;
      const targetText = guardExpected;
      const targetState = guardState;
      const targetHasDraft = guardHasDraft;
      const targetHasMention = guardHasMention;
      const rewrittenLen = lastRewrittenLen;
      isRestoring = true;
      pushDebug('restore_start', { reason, len: targetText.length, fast: Boolean(targetState), hadDraft: targetHasDraft });
      try {
        let ok = false;
        if (targetState && typeof editor.setEditorState === 'function') {
          if (targetHasDraft && !targetHasMention) {
            // Official discrete Lexical draft -> TextNode replacement (~1.9ms, 0 frames summarized, 0 frames gray, 0 selectAll blink!)
            const res = convertDraftNodesAtomically(editor, targetState);
            let after = currentSnapshot();
            if (res.ok && after.text === targetText && !after.hasDraft) {
              ok = true;
              if (guardExpected === targetText) {
                guardState = after.es;
                guardHasDraft = false;
              }
              try { lexEl.classList.remove('agy-vm-solid'); } catch {}
              pushDebug('draft_converted_atomic', { ok: true, replaced: res.replaced, gotLen: after.text.length });
            } else {
              pushDebug('atomic_miss', { res, afterLen: after.text.length, expLen: targetText.length, afterHasDraft: after.hasDraft });
              // Fallback only if atomic replacement threw or didn't produce clean TextNode
              try { lexEl.classList.add('agy-vm-solid'); } catch {}
              editor.setEditorState(targetState);
              ok = await replaceComposerTextFallback(lexEl, targetText);
              after = currentSnapshot();
              if (after.text === targetText && !after.hasDraft && guardExpected === targetText) {
                guardState = after.es;
                guardHasDraft = false;
              }
              try { lexEl.classList.remove('agy-vm-solid'); } catch {}
              pushDebug('draft_converted_fallback', { ok: after.text === targetText && !after.hasDraft, gotLen: after.text.length });
            }
          } else {
            if (targetHasDraft) {
              try { lexEl.classList.add('agy-vm-solid'); } catch {}
            } else {
              try { lexEl.classList.remove('agy-vm-solid'); } catch {}
            }
            editor.setEditorState(targetState);
            ok = true;
          }
        } else {
          ok = await replaceComposerTextFallback(lexEl, targetText);
          try { lexEl.classList.remove('agy-vm-solid'); } catch {}
        }

        const verify = currentSnapshot();
        pushDebug('restore_done', { ok, matched: verify.text === targetText, hasDraft: verify.hasDraft, gotLen: verify.text.length });
        if (ok && verify.text === targetText) {
          pulseLockedFeedback();
          if (!reportedThisSession && rewrittenLen !== targetText.length) {
            reportedThisSession = true;
            notifyHost({
              type: 'interception',
              rawLen: targetText.length,
              rewrittenLen,
              rawText: targetText
            });
          }
        }
      } catch (err) {
        try { lexEl.classList.remove('agy-vm-solid'); } catch {}
        pushDebug('restore_err', { msg: String(err?.message || err) });
      } finally {
        await sleep(30);
        isRestoring = false;
      }
    }

    function evaluateState(editorState, source) {
      if (isRestoring || !verbatimLockEnabled) return;
      const phase = getAudioPhase(getComposerScope(lexEl) || scope);
      const snap = currentSnapshot(editorState);

      if (phase === 'recording') {
        const justClickedStop = stopClickedAt > 0 && (Date.now() - stopClickedAt) < 3000;
        if (!wasRecording) {
          guardExpected = '';
          guardState = null;
          guardHasDraft = false;
          guardHasMention = false;
          guardUntil = 0;
          stopClickedAt = 0;
          reportedThisSession = false;
          try { lexEl.classList.remove('agy-vm-solid'); } catch {}
          wasRecording = true;
          isCapturingDraft = true;
          capturedRaw = snap.text;
          capturedState = snap.es;
          capturedHasDraft = snap.hasDraft;
          capturedHasMention = snap.hasMention;
          pushDebug('rec_start', { source, len: snap.text.length });
          updateAllButtons();
        } else if (justClickedStop) {
          if (capturedRaw && snap.text && snap.text !== capturedRaw) {
            stopClickedAt = 0;
            armGuard('stop_click_rewrite', snap);
          }
        } else if (snap.text && snap.text !== capturedRaw) {
          capturedRaw = snap.text;
          capturedState = snap.es;
          capturedHasDraft = snap.hasDraft;
          capturedHasMention = snap.hasMention;
          pushDebug('rec_update', { len: snap.text.length, tail: snap.text.slice(-30) });
        }
        return;
      }

      if (wasRecording) {
        stopClickedAt = 0;
        armGuard(`phase_${phase}`, snap);
        return;
      }

      if (guardExpected && Date.now() < guardUntil) {
        if (!snap.text) {
          resetSession('guard_clear_empty');
          return;
        }
        if (snap.text !== guardExpected || (phase === 'idle' && snap.hasDraft && !guardHasMention)) {
          lastRewrittenLen = snap.text.length;
          pushDebug('guard_hit', { source, gotLen: snap.text.length, expLen: guardExpected.length, hasDraft: snap.hasDraft });
          if (source === 'update') {
            queueMicrotask(() => void restoreExpected('guard_hit'));
          } else {
            void restoreExpected('guard_hit');
          }
        }
      } else if (guardExpected && Date.now() >= guardUntil) {
        resetSession('guard_expired');
      }
    }

    function onDocClick(e) {
      if (!verbatimLockEnabled) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      const btn = target.closest('button');
      if (!btn || btn.dataset?.agyVerbatimMic) return;
      const curScope = getComposerScope(lexEl) || scope;
      if (!curScope || !curScope.contains(btn)) return;
      const micBtn = findMicButton(curScope);
      const isStopBtn = (micBtn && (btn === micBtn || micBtn.contains(btn)))
        || (typeof btn.className === 'string' && btn.className.includes('bg-red-500'));
      if (!isStopBtn) return;
      const phase = getAudioPhase(curScope);
      if (phase === 'recording') {
        const snap = currentSnapshot();
        stopClickedAt = Date.now();
        if (snap.text) {
          capturedRaw = snap.text;
          capturedState = snap.es;
          capturedHasDraft = snap.hasDraft;
          capturedHasMention = snap.hasMention;
          pushDebug('stop_click_freeze', { len: snap.text.length, tail: snap.text.slice(-30) });
        }
      }
    }

    function onKeyDown(e) {
      if (isRestoring) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        if (guardExpected) resetSession('enter_send');
        return;
      }
      const isEditingKey =
        e.key === 'Backspace' ||
        e.key === 'Delete' ||
        ((e.ctrlKey || e.metaKey) && ['v', 'x', 'z'].includes((e.key || '').toLowerCase())) ||
        (!e.ctrlKey && !e.metaKey && !e.altKey && typeof e.key === 'string' && e.key.length === 1);
      if (isEditingKey && !wasRecording && guardExpected) {
        resetSession(`user_key_${e.key}`);
      }
    }

    const unregUpdate = editor.registerUpdateListener(({ editorState }) => {
      evaluateState(editorState, 'update');
    });

    phaseTimer = setInterval(() => {
      if (!verbatimLockEnabled) return;
      const phase = getAudioPhase(getComposerScope(lexEl) || scope);
      if (phase === 'recording' || wasRecording || (guardExpected && Date.now() < guardUntil)) {
        evaluateState(null, 'poll');
      }
    }, 100);

    document.addEventListener('click', onDocClick, true);
    lexEl.addEventListener('keydown', onKeyDown, true);

    editorCleanups.push(() => {
      try { unregUpdate?.(); } catch {}
      clearInterval(phaseTimer);
      document.removeEventListener('click', onDocClick, true);
      lexEl.removeEventListener('keydown', onKeyDown, true);
    });

    pushDebug('hooked', { phase: getAudioPhase(scope) });
  }

  function createButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'agy-vm-btn';
    btn.setAttribute('data-agy-verbatim-mic', '1');
    btn.innerHTML = `
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="4" y="11" width="16" height="10" rx="2.5"></rect>
        <path d="M8 11V7a4 4 0 0 1 8 0v4"></path>
      </svg>
      <span class="agy-vm-label">原声</span>
    `;
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      setEnabled(!verbatimLockEnabled, true);
    });
    return btn;
  }

  function findComposerToolbar(inputRoot) {
    if (!inputRoot) return null;
    const container = getComposerScope(inputRoot);
    const micBtn = findMicButton(container);
    if (micBtn?.parentElement) return { parent: micBtn.parentElement, before: micBtn };
    const buttons = Array.from(container.querySelectorAll('button'));
    for (let i = buttons.length - 1; i >= 0; i--) {
      const b = buttons[i];
      if (b.dataset?.agyVerbatimMic) continue;
      const aria = (b.getAttribute('aria-label') || b.title || '').toLowerCase();
      if (aria.includes('mic') || aria.includes('voice') || aria.includes('dictat') || aria.includes('send') || aria.includes('发送') || aria.includes('语音')) {
        return { parent: b.parentElement, before: b };
      }
    }
    const lastBtn = buttons.reverse().find(b => !b.dataset?.agyVerbatimMic);
    return lastBtn?.parentElement ? { parent: lastBtn.parentElement, before: lastBtn } : null;
  }

  function injectButtons() {
    ensureStyles();
    const boxRoots = document.querySelectorAll('[data-testid="agent-input-box"]');
    const inputRoots = boxRoots.length
      ? boxRoots
      : document.querySelectorAll('[aria-label="Message input"], [data-agy-original-aria-label="Message input"]');
    for (const root of inputRoots) {
      hookLexicalEditor(root);
      const scope = getComposerScope(root);
      if (!scope || scope.querySelector('[data-agy-verbatim-mic="1"]')) continue;
      const slot = findComposerToolbar(root);
      if (slot?.parent) {
        slot.parent.insertBefore(createButton(), slot.before || slot.parent.firstChild);
      }
    }
    updateAllButtons();
  }

  let injectScheduled = false;
  function scheduleInject() {
    if (injectScheduled) return;
    injectScheduled = true;
    setTimeout(() => {
      injectScheduled = false;
      injectButtons();
    }, 150);
  }

  const observer = new MutationObserver(() => scheduleInject());
  observer.observe(document.documentElement, { childList: true, subtree: true });
  injectButtons();

  window.__agyVerbatimMic = {
    version: VERSION,
    getDebug() { return debugEvents.slice(); },
    setEnabled(next) { setEnabled(next, false); },
    isEnabled() { return verbatimLockEnabled; },
    dispose() {
      observer.disconnect();
      for (const fn of editorCleanups) {
        try { fn(); } catch {}
      }
      editorCleanups.length = 0;
      sessionResetters.length = 0;
      document.querySelectorAll('[data-agy-verbatim-mic="1"]').forEach(el => el.remove());
    }
  };
})();
