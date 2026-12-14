// ── Answerly AI — Quiz Solver Content Script ─────────────────────────────────────
if (window.__answerlyQuizSolverLoaded) { /* already running */ } else {
window.__answerlyQuizSolverLoaded = true;

(function () {
  'use strict';

  let solverActive              = false;
  let stealthHidden             = false; // quiz stealth: hides ? button
  let screenshotStealthActive   = false; // screenshot stealth: shows camera button
  let observer                  = null;
  let currentCode               = null;
  const INJECTED                = 'answerly-injected';

  // ── Stealth solve keybind (customizable) ─────────────────────────────────────
  // When Quiz Stealth is on AND the user enabled a keybind in Customize, pressing
  // that key while hovering over a question triggers its answer — same as clicking
  // the invisible ? button. Config is read live from storage.
  let stealthKeybind = { enabled: false, key: '' };
  // -1 = "the mouse has not moved in this document yet". Starting at 0,0 meant
  // that after every page navigation the keybind aimed at the top-left corner
  // and silently did nothing until the user jiggled the mouse.
  let keybindMouseX  = -1, keybindMouseY = -1;
  // Keys that must never be bindable — a bare modifier would make EVERY press of
  // it fire a billed solve. Also repairs configs that already saved a bad key.
  const KEYBIND_BLOCKED = [
    'Shift','Control','Alt','Meta','AltGraph','CapsLock','Tab','Enter','Escape',
    'ContextMenu','OS','NumLock','ScrollLock','Dead','Unidentified','Process',
    'ArrowUp','ArrowDown','ArrowLeft','ArrowRight','PageUp','PageDown','Home','End',
  ];
  chrome.storage.local.get('answerlyStealthKeybind', (s) => {
    if (s.answerlyStealthKeybind) stealthKeybind = s.answerlyStealthKeybind;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area && area !== 'local') return;
    if (changes.answerlyStealthKeybind) {
      stealthKeybind = changes.answerlyStealthKeybind.newValue || { enabled: false, key: '' };
    }
  });
  document.addEventListener('mousemove', (e) => {
    keybindMouseX = e.clientX; keybindMouseY = e.clientY;
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!stealthKeybind.enabled || !stealthKeybind.key) return;
    if (!stealthHidden) return;                 // only active in Quiz Stealth mode
    if (KEYBIND_BLOCKED.includes(stealthKeybind.key)) return;
    if (e.repeat) return;                        // ignore auto-repeat from a held key
    // Never hijack a browser/OS shortcut (Ctrl+R, Cmd+F, Alt+Left …). AltGr
    // (ctrl+alt) is allowed through because it composes real characters.
    if (e.metaKey || (e.ctrlKey && !e.altKey) || (e.altKey && !e.ctrlKey)) return;
    // Case-insensitive for single characters, so CapsLock/Shift don't break it
    const want = stealthKeybind.key;
    const hit  = want.length === 1
      ? e.key.length === 1 && e.key.toLowerCase() === want.toLowerCase()
      : e.key === want;
    if (!hit) return;
    // Don't hijack the key while the user is typing. Deliberately does NOT block
    // radios/checkboxes (tagName is also "input") — clicking an option used to
    // kill the keybind for the rest of the question.
    const t = e.target;
    if (t && (t.isContentEditable ||
        (t.matches && t.matches('textarea, input[type="text"], input[type="number"], input[type="search"], input[type="email"], input[type="password"], input[type="tel"], input[type="url"], input:not([type])')))) return;

    let qEl = null;
    if (keybindMouseX >= 0) {
      const el = document.elementFromPoint(keybindMouseX, keybindMouseY);
      qEl = el && el.closest('div.question.display_question, div[id^="question_"].question, .question_holder > .question, div[data-question-type], .quiz-question');
      // The cursor is often beside a question rather than on it — in the left
      // margin, or past the end of a short line — and elementFromPoint then
      // returns the page background and the key appears to do nothing. Questions
      // never overlap vertically, so falling back to the one the cursor is level
      // with is unambiguous, and still refuses to guess when it is level with
      // none of them.
      if (!qEl) {
        qEl = findQuestions().find(q => {
          const r = q.getBoundingClientRect();
          return keybindMouseY >= r.top && keybindMouseY <= r.bottom;
        }) || null;
      }
    }
    if (!qEl) {
      // Fallback ONLY when the mouse has never moved in this document AND the
      // page shows exactly one question (one-question-per-page quizzes). Kept
      // narrow because each trigger forces a fresh billed solve.
      if (keybindMouseX >= 0) return;
      const qs = findQuestions();
      if (qs.length !== 1) return;
      qEl = qs[0];
    }
    const trigger = qEl.querySelector('.answerly-btn:not(.answerly-cam-btn)');
    if (trigger) {
      e.preventDefault();
      // Clear the "already solved" markers so the key always triggers a fresh
      // solve — guarantees usage is counted even on a previously-solved question.
      delete trigger.dataset.done;
      delete trigger.dataset.opened;
      solvedQ.delete(qEl);
      clearInflight(qEl);
      // shouldIgnoreClick() swallows a click within 1200ms of the last one as
      // an accidental double-click. That guard is right for a mouse and wrong
      // here: the keybind exists to force a fresh solve, it clears every other
      // lock to do it, and e.repeat already stops a held key. Leaving
      // lastClick set made the SECOND press a silent no-op - and the second
      // press is exactly what a student does when the first one appeared to do
      // nothing, so the feature read as completely dead.
      //
      // Softened, not removed. Dropping the guard entirely would let a student
      // who taps the key twice out of habit burn two of their 150 daily solves
      // where one used to be absorbed. A keypress gets 400ms instead of the
      // mouse's 1200ms: long enough to swallow a stutter or a bouncing key,
      // short enough that a deliberate retry lands.
      const kbLast = +(trigger.dataset.lastClick || 0);
      if (Date.now() - kbLast < 400) return;
      trigger.dataset.lastClick = String(Date.now() - 1200);
      qEl.querySelectorAll('.answerly-card').forEach(c => { delete c.dataset.loaded; });
      // A question carrying a figure is DECLINED by the ? button, and in quiz
      // stealth the "use the screenshot tool" notice is deliberately not drawn.
      // So the key produced a billed skip, no answer and nothing on screen -
      // indistinguishable from a dead keybind, and the loudest
      // "the keybind does not work" report we have had. Measured on fixture
      // keybind-figure.html: 0 solves attempted, no toast, no card, no answer.
      // A picture is the only way to answer such a question, so take one.
      // Audio is excluded - no screenshot helps you hear - so that one keeps
      // the honest decline.
      const kbText = stemOrFallback(qEl, extractData(qEl).questionText);
      if (needsScreenshotFor(qEl, kbText) && !questionNeedsHearing(qEl, kbText)) {
        const kbCam = qEl.querySelector('.answerly-cam-btn');
        if (kbCam) {
          if (kbCam.dataset.busy !== 'true') { delete kbCam.dataset.opened; kbCam.click(); }
          return;
        }
        // Screenshot stealth is off, so there is no camera button to press.
        // Drive the same capture flow directly, locking the ? button instead.
        if (trigger.dataset.busy !== 'true') {
          trigger.dataset.busy = 'true';
          doCameraCapture(trigger, qEl, kbText);
        }
        return;
      }
      trigger.click();
    }
  }, true);

  // ── Stealth screenshot keybind ──────────────────────────────────────────────
  // Its own key, not a mode of the solve keybind: both stealth modes can be on
  // at once, so one key cannot mean two things. Mirrors the solve keybind above
  // in every other respect — same mouse targeting, same blocked keys, same
  // refusal to fire while the student is typing an answer.
  let ssKeybind = { enabled: false, key: '' };
  chrome.storage.local.get('answerlyScreenshotKeybind', (s) => {
    if (s.answerlyScreenshotKeybind) ssKeybind = s.answerlyScreenshotKeybind;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.answerlyScreenshotKeybind) {
      ssKeybind = changes.answerlyScreenshotKeybind.newValue || { enabled: false, key: '' };
    }
  });
  document.addEventListener('keydown', (e) => {
    if (!ssKeybind.enabled || !ssKeybind.key) return;
    if (!screenshotStealthActive) return;        // only while Screenshot Stealth is on
    if (KEYBIND_BLOCKED.includes(ssKeybind.key)) return;
    if (e.repeat) return;
    if (e.metaKey || (e.ctrlKey && !e.altKey) || (e.altKey && !e.ctrlKey)) return;
    const want = ssKeybind.key;
    const hit  = want.length === 1
      ? e.key.length === 1 && e.key.toLowerCase() === want.toLowerCase()
      : e.key === want;
    if (!hit) return;
    const t = e.target;
    if (t && (t.isContentEditable ||
        (t.matches && t.matches('textarea, input[type="text"], input[type="number"], input[type="search"], input[type="email"], input[type="password"], input[type="tel"], input[type="url"], input:not([type])')))) return;

    let qEl = null;
    if (keybindMouseX >= 0) {
      const el = document.elementFromPoint(keybindMouseX, keybindMouseY);
      qEl = el && el.closest('div.question.display_question, div[id^="question_"].question, .question_holder > .question, div[data-question-type], .quiz-question');
      // The cursor is often beside a question rather than on it — in the left
      // margin, or past the end of a short line — and elementFromPoint then
      // returns the page background and the key appears to do nothing. Questions
      // never overlap vertically, so falling back to the one the cursor is level
      // with is unambiguous, and still refuses to guess when it is level with
      // none of them.
      if (!qEl) {
        qEl = findQuestions().find(q => {
          const r = q.getBoundingClientRect();
          return keybindMouseY >= r.top && keybindMouseY <= r.bottom;
        }) || null;
      }
    }
    if (!qEl) {
      if (keybindMouseX >= 0) return;
      const qs = findQuestions();
      if (qs.length !== 1) return;
      qEl = qs[0];
    }
    const cam = qEl.querySelector('.answerly-cam-btn');
    if (cam) {
      e.preventDefault();
      // The camera sets dataset.busy for the life of one capture; clearing it
      // here would let a second press start a capture on top of the first and
      // bill twice for one question.
      if (cam.dataset.busy === 'true') return;
      delete cam.dataset.opened;
      cam.click();
    }
  }, true);

  // ── Gradual fill (opt-in) ────────────────────────────────────────────────
  let gradualFillEnabled = false;

  // Typing speed, 1 (slowest) to 10 (fastest), set on the Customize page.
  // A TABLE rather than a formula so every notch is a speed someone chose,
  // and index 4 is exactly 1.0 - the fixed speed this shipped with - so a
  // student who never touches the slider sees no change whatsoever.
  //
  // Against the 120-300ms base (avg 210ms a word) those land near:
  //    1 ~ 40 wpm   real typing, for a short answer read over the shoulder
  //    5 ~ 285 wpm  the old fixed speed, and still the default
  //   10 ~ 1430 wpm near instant, for when the edit history is not the point
  //
  // Read per tick, not once per fill, so moving the slider mid-essay takes
  // effect on the very next word instead of after the current answer ends.
  const GRADUAL_SPEEDS  = [7.0, 4.6, 3.0, 1.9, 1.0, 0.72, 0.52, 0.38, 0.28, 0.20];
  const GRADUAL_DEFAULT = 5;
  let gradualFillSpeed  = GRADUAL_DEFAULT;
  // Anything unset, non-numeric or out of range falls back to the default
  // rather than to NaN, which would make the delay NaN and stall the fill
  // forever on a box the student is watching.
  function gradualSpeedFrom(v) {
    // typeof first: Number(true) is 1, so a boolean in this key would read
    // as speed 1 and quietly type seven times slower than asked.
    if (typeof v !== 'number' && typeof v !== 'string') return GRADUAL_DEFAULT;
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 1 && n <= 10 ? n : GRADUAL_DEFAULT;
  }
  const gradualMult = () => GRADUAL_SPEEDS[gradualFillSpeed - 1];

  chrome.storage.local.get(['answerlyGradualFill', 'answerlyGradualFillSpeed'], (s) => {
    gradualFillEnabled = !!s.answerlyGradualFill;
    gradualFillSpeed   = gradualSpeedFrom(s.answerlyGradualFillSpeed);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area && area !== 'local') return;
    if (changes.answerlyGradualFill) gradualFillEnabled = !!changes.answerlyGradualFill.newValue;
    if (changes.answerlyGradualFillSpeed) {
      gradualFillSpeed = gradualSpeedFrom(changes.answerlyGradualFillSpeed.newValue);
    }
  });
  function gradualFill(el, text, onDone) {
    const words = text.split(/(\s+)/);
    let i = 0, soFar = '';
    const fire = () => ['input', 'change'].forEach(t =>
      el.dispatchEvent(new Event(t, { bubbles: true })));
    el.innerText = '';
    (function next() {
      if (i >= words.length) { fire(); if (onDone) onDone(); return; }
      const chunk = Math.min(1 + Math.floor(Math.random() * 2), words.length - i);
      soFar += words.slice(i, i + chunk).join('');
      el.innerText = soFar;
      i += chunk;
      fire();
      setTimeout(next, Math.round((120 + Math.floor(Math.random() * 180)) * gradualMult()));
    })();
  }

  const DEFAULT_THEME = {
    accentColor: '#7c5cfc',
    cardBg:      '#1a1a2e',
    cardBorder:  '#7c5cfc',
    answerBg:    '#0f0f1e',
    buttonColor: '#a090f0',
    // Forced bold made the answer the only heavy text in the card, which is
    // what the eye lands on first however well the colours blend.
    answerWeight: 800,
    answerColor: '#ffffff',
    hintColor:   '#c0c0d8',
    opacity:     100,
  };
  let theme = { ...DEFAULT_THEME };

  // The drag box was always purple with a red crosshair, whatever the student
  // had themed. Its colours and opacity now live in the same saved theme as
  // everything else (Customize page). Same helper as screenshotTool.js so every
  // drag box agrees.
  function selectionStyle(t) {
    const hex = v => (/^#[0-9a-f]{6}$/i.test(String(v || '').trim()) ? String(v).trim() : null);
    const box = hex(t && t.selectionColor) || '#7c5cfc';
    const op  = Number(t && t.selectionOpacity);
    const n   = parseInt(box.slice(1), 16);
    return {
      box,
      cross: hex(t && t.crosshairColor) || '#ff3b3b',
      // Floored at 10%: a box you cannot see is a crop you cannot aim.
      alpha: Number.isFinite(op) ? Math.min(100, Math.max(10, op)) / 100 : 1,
      hint:  'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',.4)',
    };
  }
  // Read fresh every time an overlay opens. Camera-only stealth never loads the
  // theme, so the in-memory copy can still be the defaults.
  function loadSelectionStyle(cb) {
    try {
      chrome.storage.local.get('answerlySession', (sess) => {
        if (chrome.runtime.lastError) return;
        const code = sess && sess.answerlySession && sess.answerlySession.code;
        const key  = code ? 'answerlyTheme_' + code : 'answerlyTheme';
        chrome.storage.local.get(key, (t) => {
          if (chrome.runtime.lastError || !t) return;
          cb(selectionStyle(t[key]));
        });
      });
    } catch (e) { /* extension reloaded under the page; keep what we have */ }
  }
  // A theme saved before answerBg existed has no such key, and falling back to a
  // hardcoded dark box meant every light theme from that era rendered a black
  // slab inside a pale card — the exact thing the setting was added to fix.
  // Derive it from the card instead: light card, white box; dark card, the
  // original dark box, so existing dark themes are untouched.
  function answerBgFor(t) {
    if (t && t.answerBg) return t.answerBg;
    const bg = (t && t.cardBg) || DEFAULT_THEME.cardBg;
    const m = /^#?([0-9a-f]{6})$/i.exec(String(bg).trim());
    if (!m) return DEFAULT_THEME.answerBg;
    const n = parseInt(m[1], 16);
    const lum = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    const L = 0.2126 * lum[0] + 0.7152 * lum[1] + 0.0722 * lum[2];
    return L > 0.4 ? '#ffffff' : DEFAULT_THEME.answerBg;
  }


  // ── Single source of truth ─────────────────────────────────────────────────
  // Storage is authoritative. Every entry point (bootstrap, storage.onChanged,
  // runtime messages) funnels through syncState(); render() is idempotent.
  // This is what makes state survive Canvas's one-question-per-page navigation:
  // a re-injected OR already-loaded document always re-reads the real state
  // instead of relying on a message that may never arrive.
  let stateReady      = false;
  let syncChain       = Promise.resolve();
  let pendingSolveAll = 0;

  function readState() {
    return new Promise(resolve => {
      chrome.storage.local.get([
        'answerlyQuizActive', 'answerlyQuizStealthActive',
        'answerlyScreenshotActive', 'answerlyScreenshotStealthActive', 'answerlySession'
      ], (s) => {
        // A failed read (worker restart / invalidated context) returns an empty
        // object. Treating that as "everything is off" would wipe the buttons off
        // a working page, so bail out and keep whatever is already rendered.
        if (chrome.runtime.lastError || !s || typeof s !== 'object') { resolve(null); return; }
        // Same defence for a read that "succeeds" but comes back blank: once we
        // have seen a real session, a result with no session at all is a racy or
        // half-torn-down read, never a genuine "user turned everything off".
        if (stateReady && currentCode && !s.answerlySession) { resolve(null); return; }
        currentCode = s.answerlySession?.code || null;
        const themeKey = currentCode ? 'answerlyTheme_' + currentCode : 'answerlyTheme';
        // Chained, not raced — nothing injects until the theme is resolved too,
        // so buttons are never built with the default theme or a stale mode.
        chrome.storage.local.get(themeKey, (t) => {
          theme = { ...DEFAULT_THEME, ...(t[themeKey] || {}) };
          applyThemeVars();
          // A stealth flag is only meaningful while its PARENT tool is on.
          // Both stealth flags can be stranded `true` in storage (e.g. the
          // screenshot widget's own X button clears answerlyScreenshotActive but
          // not its stealth flag), which is what made stealth buttons appear on
          // a fresh page even though the toggle was off.
          resolve({
            quizActive:  !!s.answerlyQuizActive,
            quizStealth: !!(s.answerlyQuizActive       && s.answerlyQuizStealthActive),
            ssStealth:   !!(s.answerlyScreenshotActive && s.answerlyScreenshotStealthActive),
          });
        });
      });
    });
  }

  // Idempotent: re-renders ONLY on an actual state transition (or force).
  function syncState(force) {
    syncChain = syncChain.then(readState).then(st => {
      if (!st) return;              // read failed — keep the current render
      const changed = !!force || !stateReady ||
        st.quizActive  !== solverActive ||
        st.quizStealth !== stealthHidden ||
        st.ssStealth   !== screenshotStealthActive;

      solverActive            = st.quizActive;
      stealthHidden           = st.quizStealth;   // BIDIRECTIONAL — never latches on
      screenshotStealthActive = st.ssStealth;
      stateReady              = true;

      if (changed) render();
      drainPendingSolveAll();
    }).catch(() => { /* extension context invalidated — ignore */ });
    return syncChain;
  }

  function render() {
    removeAll();                       // also disconnects + nulls the observer
    // New Quizzes owns this page — leave it entirely to newQuizSolver.js. The
    // removeAll() above also clears anything injected before React swapped the
    // page over to New Quizzes markup.
    if (isNewQuizzesPage()) return;
    if (!solverActive && !screenshotStealthActive) return;
    injectStyles();
    if (solverActive) injectButtons();
    else              injectCameraOnlyButtons();
    startObserver();
  }

  // ── Solve bookkeeping ──────────────────────────────────────────────────────
  // Keyed on the QUESTION element so it survives removeAll() (which only deletes
  // our own injected nodes, never Canvas's DOM). Deliberately NOT persisted —
  // a Next-click is a new document, therefore a new question.
  // Replaces the old dataset.opened flag, which was also set by merely VIEWING
  // a card and so permanently blocked Solve All on one-question-per-page quizzes.
  const solvedQ   = new WeakSet();
  const inflightQ = new Map();      // qEl -> dispatch timestamp

  // Locks a trigger button while its solve is in flight. The watchdog matters:
  // an MV3 service-worker teardown can drop the response callback, and without
  // it dataset.done stayed 'true' forever — the button looked alive but every
  // further click did nothing. That is the "works sometimes" stealth bug.
  function lockBtn(btn) {
    if (!btn) return;
    btn.dataset.done = 'true';
    // Last-resort release. Unconditional: previously this skipped buttons marked
    // solved, so after ONE successful solve the button was dead forever and only
    // a deactivate/activate cycle brought it back.
    setTimeout(() => { btn.dataset.done = ''; }, 90000);
  }

  // ── Quiz-level context ──────────────────────────────────────────────────────
  // Reads the quiz's description / instructions and any shared reading passages
  // ONCE per page, and hands that back so it can ride along with each solve as
  // reference material. This is what lets passage-based and "based on the
  // reading / chapter X" quizzes answer correctly — previously each question was
  // sent to the AI in isolation, with the shared context it referred to invisible.
  let quizContextCache = null;      // null = not computed yet; '' = computed, empty
  function getQuizContext() {
    if (quizContextCache === null) {
      try { quizContextCache = extractQuizContext(); } catch { quizContextCache = ''; }
    }
    return quizContextCache;
  }

  // -- Shared figure ----------------------------------------------------------
  // A quiz often renders a chart, table or diagram ABOVE a run of questions that
  // all refer back to it ("use the information below to answer 36 & 37").
  // extractQuizContext already carries that block, but it reads innerText and a
  // histogram has none - so the question reached the model complete except for
  // the one thing that answers it, and the model answered anyway. Measured on
  // the real question a student sent in: 0/6 without the picture (confidently
  // "skewed to the right" every single time), 6/6 with it.
  //
  // Page-level, exactly like quizContext, and read from the same blocks: a
  // figure is attached to every question the surrounding text is attached to.
  const STIMULUS_MAX_IMAGES = 2;
  const STIMULUS_MAX_DIM    = 1400;   // long edge, to bound tokens and cost
  const STIMULUS_MIN_DIM    = 80;     // smaller than this is an icon, not a figure

  function stimulusHosts() {
    const hosts = [];
    const desc = findQuizDescEl();
    if (desc) hosts.push(desc);
    document.querySelectorAll('.question.text_only_question').forEach(q => hosts.push(q));
    return hosts;
  }

  // imageIsDecorative() already rejects images KNOWN to be small. The floor here
  // is the same idea with the sizes this path can see, so a course banner or a
  // bullet icon sitting in the instructions is never mistaken for the figure.
  // A size of 0 means "not loaded yet" on a lazy image and must NOT disqualify
  // it: the fetch below works from the URL and never needs it to have rendered.
  function stimulusMediaIn(host) {
    const out = [];
    try {
      host.querySelectorAll('img, canvas').forEach(el => {
        if (el.tagName === 'IMG') {
          if (!el.getAttribute('src')) return;
          if (imageIsDecorative(el)) return;
        }
        const w = el.naturalWidth || el.width || 0;
        const h = el.naturalHeight || el.height || 0;
        if (w && h && (w < STIMULUS_MIN_DIM || h < STIMULUS_MIN_DIM)) return;
        out.push(el);
      });
    } catch { /* detached host */ }
    return out;
  }

  // Draw an element straight onto a canvas. Returns null when the canvas is
  // tainted by a cross-origin image, which is exactly when the worker fetch
  // below is needed instead.
  function drawElToDataUrl(el) {
    try {
      const w = el.naturalWidth || el.width || 0;
      const h = el.naturalHeight || el.height || 0;
      if (!w || !h) return null;
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(el, 0, 0);
      return c.toDataURL('image/png');
    } catch { return null; }
  }

  function shrinkDataUrl(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
          if (!longEdge || longEdge <= STIMULUS_MAX_DIM) { resolve(dataUrl); return; }
          const scale = STIMULUS_MAX_DIM / longEdge;
          const c = document.createElement('canvas');
          c.width  = Math.max(1, Math.round(img.naturalWidth  * scale));
          c.height = Math.max(1, Math.round(img.naturalHeight * scale));
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          resolve(c.toDataURL('image/png'));
        } catch { resolve(dataUrl); }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  function mediaToDataUrl(el) {
    return new Promise((resolve) => {
      if (el.tagName === 'CANVAS') { resolve(drawElToDataUrl(el)); return; }
      let src = '';
      try { src = el.currentSrc || el.getAttribute('src') || ''; } catch {}
      if (!src) { resolve(null); return; }
      // A blob: URL belongs to this page and the worker cannot fetch it, so it
      // goes through the canvas. Everything else goes to the worker: it holds
      // <all_urls>, so a cross-origin Canvas upload that would taint a page
      // canvas still comes back, and at full resolution.
      if (/^blob:/i.test(src)) { resolve(drawElToDataUrl(el)); return; }
      let settled = false;
      const fallBack = () => { if (!settled) { settled = true; resolve(drawElToDataUrl(el)); } };
      const timer = setTimeout(fallBack, 8000);
      let abs = src;
      try { abs = new URL(src, location.href).href; } catch {}
      try {
        chrome.runtime.sendMessage({ type: 'FETCH_IMAGE', url: abs }, (resp) => {
          if (settled) return;
          clearTimeout(timer);
          if (chrome.runtime.lastError || !resp || !resp.dataUrl) { fallBack(); return; }
          settled = true;
          resolve(resp.dataUrl);
        });
      } catch { clearTimeout(timer); fallBack(); }
    });
  }

  // Resolved at most once per page. Never rejects - a figure that cannot be
  // read must leave the solve exactly as it was, never break it.
  let stimulusPromise = null;
  function getStimulusImages() {
    if (!stimulusPromise) {
      stimulusPromise = (async () => {
        const els = [];
        for (const host of stimulusHosts()) {
          for (const el of stimulusMediaIn(host)) {
            if (els.length >= STIMULUS_MAX_IMAGES) break;
            els.push(el);
          }
          if (els.length >= STIMULUS_MAX_IMAGES) break;
        }
        const outs = [];
        for (const el of els) {
          let url = null;
          try { url = await mediaToDataUrl(el); } catch {}
          if (!url) continue;
          try { url = await shrinkDataUrl(url); } catch {}
          if (url) outs.push(url);
        }
        return outs;
      })().catch(() => []);
    }
    return stimulusPromise;
  }

  // The quiz description element, or null. Lifted out of extractQuizContext so
  // the shared-figure code below asks the SAME question about the SAME element -
  // two copies of this selector list would drift, and the figure would end up
  // being read from a different block than the text.
  const QUIZ_DESC_SELECTORS = [
    '#quiz_instructions', '.quiz-instructions', '.quiz_description',
    '.description.user_content', '.description', '[data-region="quiz_description"]',
    '#quiz_show .user_content', '.quiz-header .user_content',
  ];
  function findQuizDescEl() {
    for (const sel of QUIZ_DESC_SELECTORS) {
      const el = document.querySelector(sel);
      if (el && !el.closest('.question') && (el.innerText || '').trim().length > 15) return el;
    }
    // Heuristic fallback: the first substantial .user_content / .description block
    // that is NOT part of a question and sits ABOVE the first question — which is
    // exactly where Canvas renders the quiz instructions, whatever it classes it.
    const firstQ = document.querySelector('.question.display_question, .question_holder, .question');
    const blocks = document.querySelectorAll('.user_content, .description, [class*="instructions"]');
    for (const el of blocks) {
      if (el.closest('.question')) continue;
      if ((el.innerText || '').trim().length < 15) continue;
      const above = !firstQ ||
        (firstQ.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING);
      if (above) return el;
    }
    return null;
  }

  function extractQuizContext() {
    const parts = [];

    // 1. The quiz description / instructions block. This is the single most
    //    important thing to capture: on grammar/"identify the ___" quizzes each
    //    question is just a sentence + word options, and WITHOUT the instruction
    //    ("Find the adverb") the model has no idea what it is being asked and
    //    scores near random. So try the known Canvas containers first, then fall
    //    back to a structural heuristic so a class name we didn't predict can't
    //    make us miss it.
    const descEl = findQuizDescEl();
    if (descEl) parts.push((descEl.innerText || '').trim());

    // 2. Shared reading passages: Canvas "text (no question)" items render as a
    //    question with a stem but no answers. Other questions refer back to these
    //    ("read the passage above"), so they are exactly the context to include.
    document.querySelectorAll('.question.text_only_question').forEach(q => {
      const te = q.querySelector('.question_text, .text');
      const t  = te ? (te.innerText || '').trim() : '';
      if (t && t.length > 20) parts.push(t);
    });

    // Drop purely administrative text (time limits, attempts, honor-code, etc.)
    // — it adds no answering value and only dilutes the real context.
    //
    // "save (your )?answers" is deliberately qualified: bare, it also matched
    // "Save your answers as fractions, not decimals" — a pure formatting rule —
    // and threw it away. It must look like advice about saving PROGRESS.
    const ADMIN = /time limit|attempts? allowed|this quiz was locked|once you (submit|start|begin)|you have \d+\s*(minute|hour|second)|no calculator|academic (integrity|honesty|dishonesty)|honor (code|pledge)|do not (refresh|close|navigate)|points? (possible|each)|due (date|at)|multiple attempts|save (your )?answers?\s+(often|frequently|periodically|regularly|as you go|before|after)|proctor/i;

    // Instructors routinely put admin and instruction in ONE sentence —
    // "Due at 11:59pm — express all answers in scientific notation." Filtering
    // whole lines threw the formatting rule out with the due date, so filter at
    // clause level instead. The separators are captured and re-emitted, so a
    // clause that is KEPT is rejoined byte-for-byte: "Last Name - First Name"
    // survives a split on " - " intact.
    const CLAUSE = /((?:(?<=[.;!?])\s+)|(?:\s+[—–]\s+)|(?:\s+-\s+))/;
    const stripAdmin = (line) => {
      const pieces = line.split(CLAUSE);   // [seg, sep, seg, sep, ...]
      let out = '';
      let prevKept = -2;
      for (let i = 0; i < pieces.length; i += 2) {
        const seg = pieces[i];
        if (!seg || ADMIN.test(seg)) continue;        // drop segment + its separator
        // Reuse the original separator only when it genuinely joined this segment
        // to the last one we kept. Otherwise it belonged to text we just dropped,
        // and re-emitting it strands a dangling " - " mid-sentence.
        const sep = out ? (prevKept === i - 2 ? (pieces[i - 1] || ' ') : ' ') : '';
        out += sep + seg;
        prevKept = i;
      }
      return out.trim();
    };

    let ctx = parts.join('\n\n')
      .split('\n')
      .map(line => stripAdmin(line.trim()))
      .filter(Boolean)
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (ctx.length < 25) return '';                  // nothing worth sending
    if (ctx.length > 6000) ctx = ctx.slice(0, 6000).trim() + '…';
    return ctx;
  }

  // A sleeping MV3 service worker rejects the first message with "Could not
  // establish connection / Receiving end does not exist". That request never
  // reached the backend, so retrying is safe and cannot double-bill. Without it
  // the first click after an idle period silently did nothing — the single
  // biggest cause of "stealth works sometimes and sometimes it doesn't".
  // Deliberately does NOT retry "message port closed", which can mean the
  // request WAS delivered and could therefore charge twice.
  // ── Quiz identity ─────────────────────────────────────────────────────────
  // The title of the quiz being solved, sent with every solve so the backend can
  // tell which quiz a set of solves belongs to. Without it, scores and solves
  // could not be joined: a reported score looked identical whether Answerly had
  // solved that quiz or the student had merely opened an old results page, which
  // made quizzes the extension never touched look like Answerly failures.
  // Matches extractTitle() in scoreReporter.js so the two sides agree.
  // Cached per URL path, not once per page session. A cache that never expired
  // was wrong the moment a student moved from one quiz to the next without a full
  // reload: every later solve kept the FIRST quiz's name, so the score for the
  // quiz they actually took came back reading "Answerly did not solve this".
  let quizTitleCache = null;
  let quizTitlePath  = null;
  function getQuizTitle() {
    const path = location.pathname;
    if (quizTitlePath !== path) quizTitleCache = null;   // different quiz — re-read
    if (quizTitleCache !== null) return quizTitleCache;
    let t = '';
    try {
      // Priority order, not a comma list. querySelector with commas returns
      // whichever element comes FIRST IN THE DOCUMENT, so a generic <h1>
      // earlier in the page beat #quiz_title - which is how one quiz came to
      // be logged under two different names ("PQ Location" and "Location")
      // and why its score could not be matched to its own solves. All three
      // files run the identical chain so the solver and the score reporter
      // always agree on the name.
      const el = ['#quiz_title', '.quiz-header h1', 'h1.quiz-header__title', '#content h1', 'h1']
        .reduce(function (found, sel) { return found || document.querySelector(sel); }, null);
      t = el ? String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
      if (!t) {
        const crumbs = document.querySelectorAll('#breadcrumbs li a, nav[aria-label="breadcrumbs"] a');
        if (crumbs.length) {
          t = String(crumbs[crumbs.length - 1].textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        }
      }
    } catch { t = ''; }
    // Only cache a real hit — the header can mount after the first question on
    // a SPA-rendered page, and caching '' would lock in the miss for the attempt.
    if (t) { quizTitleCache = t; quizTitlePath = path; }
    return t;
  }

  // ── Did the answer actually land? ─────────────────────────────────────────
  // The backend logs what the AI answered; only the page knows whether that
  // answer was successfully selected or typed in. Reporting it closes the blind
  // spot where the log looks perfect while nothing is being filled in.
  // Fire-and-forget — never blocks or fails a solve.
  function reportOutcome(resp, matched, detail) {
    try {
      const id = resp && resp.solveId;
      if (!id) return;
      chrome.runtime.sendMessage(
        { type: 'REPORT_OUTCOME', solveId: id, matched: !!matched, detail },
        () => void chrome.runtime.lastError
      );
    } catch { /* extension context invalidated */ }
  }

  // WHY a selection failed, not merely that it did. A bare "no option matched"
  // cannot tell a scrape that read no options at all from a page that
  // re-rendered before the answer came back — two different bugs with the same
  // symptom, and no way to pick between them after the fact.
  function selectFailDetail(qEl, options, resp) {
    try {
      const radios = qEl.querySelectorAll('input[type="radio"]').length;
      const cbs    = qEl.querySelectorAll('input[type="checkbox"]').length;
      const parts  = Array.isArray(resp && resp.answerParts) ? resp.answerParts.length : 0;
      return `no option matched | sent=${(options || []).length} radios=${radios} cbs=${cbs} parts=${parts}`;
    } catch { return 'no option matched'; }
  }


  // ── Cross-question context ───────────────────────────────────────────────────
  // Every question visible on the quiz, plus any seen earlier on a one-question-
  // at-a-time quiz, sent along with each solve. Quizzes answer each other: on a
  // real ASL quiz one question's choices said "31 schools in 13 African
  // countries" and the next question, solved alone, came back "13-17 schools".
  //
  // Remembered questions live in chrome.storage.local, never in the page's own
  // sessionStorage/localStorage: anything written there is readable by Canvas
  // and by proctoring scripts, and stealth users must leave no trace.
  const QUIZ_DIGEST_LIMIT  = 10000;  // characters sent (backend caps at the same)
  const QUIZ_DIGEST_MAX_Q  = 60;     // questions remembered per quiz
  const QUIZ_DIGEST_TTL_MS = 12 * 3600 * 1000;
  const QUIZ_DIGEST_STORE  = 'answerlyQuizDigests';
  const quizDigestKey = (() => {
    const m = location.pathname.match(/\/courses\/\d+\/(?:quizzes|assignments)\/\d+/);
    return location.host + (m ? m[0] : location.pathname);
  })();
  const quizDigestSeen = new Map();   // insertion order = order first seen
  let quizDigestCache = { at: 0, text: '' };
  let quizDigestSig   = '';        // what the page looked like at the last scan
  let quizDigestSaveTimer = null;

  try {
    chrome.storage.local.get(QUIZ_DIGEST_STORE, (s) => {
      if (chrome.runtime.lastError || !s) return;
      const entry = (s[QUIZ_DIGEST_STORE] || {})[quizDigestKey];
      if (!entry || !Array.isArray(entry.list) || Date.now() - entry.at > QUIZ_DIGEST_TTL_MS) return;
      // Earlier questions go first, keeping the list in quiz order.
      const current = [...quizDigestSeen.entries()];
      quizDigestSeen.clear();
      entry.list.forEach(e => { if (e && e.k) quizDigestSeen.set(e.k, e); });
      current.forEach(([k, v]) => quizDigestSeen.set(k, v));
      quizDigestCache.at = 0;
      quizDigestSig = '';
    });
  } catch { /* extension context gone — nothing to restore */ }

  function saveQuizDigest() {
    clearTimeout(quizDigestSaveTimer);
    quizDigestSaveTimer = setTimeout(() => {
      try {
        chrome.storage.local.get(QUIZ_DIGEST_STORE, (s) => {
          if (chrome.runtime.lastError) return;
          const all = (s && s[QUIZ_DIGEST_STORE]) || {};
          all[quizDigestKey] = { at: Date.now(), list: [...quizDigestSeen.values()].slice(-QUIZ_DIGEST_MAX_Q) };
          // Keep only recent quizzes so this never grows without bound.
          const keep = Object.entries(all)
            .filter(([, v]) => v && Date.now() - v.at < QUIZ_DIGEST_TTL_MS)
            .sort((a, b) => b[1].at - a[1].at).slice(0, 20);
          chrome.storage.local.set({ [QUIZ_DIGEST_STORE]: Object.fromEntries(keep) }, () => void chrome.runtime.lastError);
        });
      } catch { /* ignore */ }
    }, 1000);
  }

  // Called on every recovery tick as well as on each solve, so a question the
  // student only LOOKED at on a one-at-a-time quiz is still remembered. Re-reads
  // the questions only when the page changed, so a static 60-question page is
  // not re-parsed every two seconds.
  function getRelatedQuestions() {
    const qEls = findQuestions();
    const sig  = qEls.length + ':' + qEls.map(q => (q.textContent || '').length).join(',');
    if (sig === quizDigestSig && quizDigestCache.at) return quizDigestCache.text;
    quizDigestSig = sig;
    let grew = false;
    for (const qEl of qEls) {
      let d;
      try { d = extractData(qEl); } catch { continue; }
      const q = String((d && d.questionText) || '').replace(/\s+/g, ' ').trim();
      if (!q) continue;
      const k = q.slice(0, 200).toLowerCase();
      const o = ((d && d.options) || [])
        .map(x => String(x).replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean).slice(0, 10);
      if (!quizDigestSeen.has(k)) grew = true;
      quizDigestSeen.set(k, { k, q: q.slice(0, 300), o });
    }
    while (quizDigestSeen.size > QUIZ_DIGEST_MAX_Q) quizDigestSeen.delete(quizDigestSeen.keys().next().value);
    if (grew) saveQuizDigest();
    const list = [...quizDigestSeen.values()];
    // A single question has nothing to cross-reference.
    let text = list.length < 2 ? '' : list
      .map((e, i) => `Q${i + 1}. ${e.q}` + (e.o.length ? `\n   Choices: ${e.o.join(' | ')}` : ''))
      .join('\n');
    if (text.length > QUIZ_DIGEST_LIMIT) text = text.slice(0, QUIZ_DIGEST_LIMIT);
    quizDigestCache = { at: Date.now(), text };
    return text;
  }


  // ── "Upload your material" prompt ────────────────────────────────────────────
  // A quiz about one specific film, lecture or reading tests what THAT source
  // said, and general knowledge can only guess at it. Two real quizzes lost most
  // of their points exactly this way — a film quiz, and an ASL quiz asking for
  // strategies "as listed in the text" — with no notes uploaded, because the
  // students had no idea it mattered. Shown once per quiz, in normal mode only:
  // stealth must stay invisible, so it never appears there.
  const NOTES_NUDGE_RE = new RegExp([
    '\\b(film|video|documentary|movie|lecture|podcast)\\b',
    '\\b(listed|stated|described|discussed|mentioned|shown|explained|defined) in (the|your|this) (text|textbook|reading|article|chapter|lecture|video|film|book|notes)\\b',
    '\\baccording to (the|your|this) (text|textbook|reading|article|author|chapter|lecture|video|film|book|notes|professor|instructor)\\b',
    '\\bin (the|your) (textbook|reading|assigned reading)\\b',
  ].join('|'), 'i');
  // A weekly or chapter quiz is drawn from that week's assigned material even
  // when no question says so out loud. "Week 12 Quiz" cost one student ~33
  // points on two textbook definitions ("consultant", "How?") that every model
  // we tested answers from general knowledge instead - both flip to correct
  // once the chapter is uploaded. Title only: a question body that happens to
  // mention a chapter number is not the same signal.
  const NOTES_NUDGE_TITLE_RE = /\b(week|chapter|ch\.?|module|unit|lesson)\s*#?\s*\d{1,2}\b/i;
  const NOTES_NUDGE_STORE = 'answerlyNotesNudgeShown';
  let notesNudgeState = 'pending';   // 'pending' → 'checking' → 'done'
  let notesNudgeTries = 0;

  function notesNudgeSource(match) {
    const w = String(match).toLowerCase();
    if (/film|video|documentary|movie/.test(w)) return 'a specific film or video';
    if (/lecture|podcast|professor|instructor/.test(w)) return 'a specific lecture';
    return 'a specific reading or textbook';
  }

  function maybeShowNotesNudge() {
    if (notesNudgeState !== 'pending' || !solverActive || stealthHidden) return;
    if (!(findQuestions().length > 0)) return;
    // Questions can render late, so keep looking for ~20s, then stop for good.
    if (++notesNudgeTries > 10) { notesNudgeState = 'done'; return; }
    try { getRelatedQuestions(); } catch {}
    const texts = [getQuizTitle(), ...[...quizDigestSeen.values()].map(e => e.q)];
    try { texts.push(getQuizContext()); } catch {}
    const m = texts.join('\n').match(NOTES_NUDGE_RE);
    let source = m ? notesNudgeSource(m[0]) : '';
    if (!source && NOTES_NUDGE_TITLE_RE.test(String(getQuizTitle() || ''))) source = 'one week or chapter of your course';
    if (!source) return;
    notesNudgeState = 'checking';
    try {
      chrome.storage.local.get(['answerlyContextFile', NOTES_NUDGE_STORE], (s) => {
        if (chrome.runtime.lastError || !s) { notesNudgeState = 'pending'; return; }
        notesNudgeState = 'done';
        if (s.answerlyContextFile && s.answerlyContextFile.context) return;  // already uploaded
        const shown = s[NOTES_NUDGE_STORE] || {};
        if (shown[quizDigestKey]) return;                                   // once per quiz
        if (!solverActive || stealthHidden) return;                         // mode changed meanwhile
        shown[quizDigestKey] = Date.now();
        const keep = Object.entries(shown).sort((a, b) => b[1] - a[1]).slice(0, 200);
        chrome.storage.local.set({ [NOTES_NUDGE_STORE]: Object.fromEntries(keep) }, () => void chrome.runtime.lastError);
        showNotesNudge(source);
      });
    } catch { notesNudgeState = 'done'; }
  }

  function showNotesNudge(source) {
    if (document.getElementById('answerly-notes-nudge')) return;
    const accent = (theme && theme.accentColor) || DEFAULT_THEME.accentColor;
    const box = document.createElement('div');
    box.id = 'answerly-notes-nudge';
    box.className = INJECTED;
    box.setAttribute('role', 'status');
    box.style.cssText = [
      'position:fixed', 'left:16px', 'bottom:16px', 'z-index:2147483646', 'max-width:320px',
      'background:#0f0f12', 'color:#f0f0f5', 'border:1px solid #2e2e3e', 'border-left:4px solid ' + accent,
      'border-radius:10px', 'padding:12px 34px 12px 14px', 'box-shadow:0 8px 28px rgba(0,0,0,.45)',
      "font:13px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif", 'text-align:left',
    ].map(r => r + ' !important').join(';');
    const title = document.createElement('div');
    title.textContent = 'Better answers for this quiz';
    title.style.cssText = 'font-weight:700 !important;margin-bottom:4px !important;color:' + accent + ' !important';
    const body = document.createElement('div');
    body.textContent = 'This quiz looks like it is based on ' + source + '. Answerly is more accurate on quizzes like this when you upload your notes, transcript or reading. Click the Answerly icon, then Upload notes.';
    const x = document.createElement('button');
    x.type = 'button';
    x.setAttribute('aria-label', 'Dismiss');
    x.textContent = '×';
    x.style.cssText = 'position:absolute !important;top:6px !important;right:8px !important;background:none !important;border:none !important;color:#8a8aa0 !important;font-size:18px !important;line-height:1 !important;cursor:pointer !important;padding:2px 4px !important';
    x.addEventListener('click', () => box.remove());
    box.append(title, body, x);
    document.body.appendChild(box);
    setTimeout(() => box.remove(), 15000);
  }

  function sendSolve(msg, cb, attempt) {
    // A shared figure has to be fetched and rasterised, which is async, so the
    // send waits on it. Resolved once per page and cached, so only the first
    // question pays, every later one resolves in a microtask, and a quiz with
    // no figure waits on an empty array and is sent exactly as before.
    if (msg && msg.type === 'SOLVE_QUESTION' && !('stimulusImages' in msg)) {
      msg.stimulusImages = [];            // claim the slot so a retry skips this
      getStimulusImages().then((imgs) => {
        if (imgs && imgs.length) msg.stimulusImages = imgs;
        dispatchSolve(msg, cb, attempt);
      });
      return;
    }
    dispatchSolve(msg, cb, attempt);
  }

  function dispatchSolve(msg, cb, attempt) {
    attempt = attempt || 1;
    // Attach the quiz's own description / shared reading as extra context on the
    // FIRST send only (retries reuse the same msg object, which already has it).
    // Purely additive — if the quiz has nothing substantive, nothing is attached
    // and the request is byte-for-byte what it was before.
    if (msg && (msg.type === 'SOLVE_QUESTION' || msg.type === 'SOLVE_MATCHING') &&
        !('quizContext' in msg)) {
      const qc = getQuizContext();
      if (qc) msg.quizContext = qc;
    }
    // Cross-question context: the rest of the quiz, for consistency between
    // questions. Only for text solves; nothing is attached on a one-question page.
    if (msg && (msg.type === 'SOLVE_QUESTION' || msg.type === 'SOLVE_MATCHING') &&
        !('relatedQuestions' in msg)) {
      let rq = '';
      try { rq = getRelatedQuestions(); } catch {}
      if (rq) msg.relatedQuestions = rq;
    }
    // Quiz identity — attached to every solve type, including screenshots.
    if (msg && !('quizTitle' in msg)) {
      const qt = getQuizTitle();
      if (qt) msg.quizTitle = qt;
    }
    let settled = false;
    const finish = (resp) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cb(resp);
    };
    // Safety net: if the worker dies mid-flight the response callback may never
    // fire at all. Without this the question stayed "in flight" and every later
    // click was ignored. Sized past the background's own 75s request timeout so
    // it only ever fires when the response is genuinely lost — and it does NOT
    // auto-retry, because that request may have reached the backend and billed.
    const timer = setTimeout(() => finish(undefined), 80000);
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        const err = chrome.runtime.lastError;
        const undelivered = err && /could not establish connection|receiving end does not exist/i
          .test(err.message || '');
        if (undelivered && attempt < 4) {
          clearTimeout(timer);
          settled = true;
          setTimeout(() => sendSolve(msg, cb, attempt + 1), 300 * attempt);
          return;
        }
        finish(resp);
      });
    } catch {
      finish(undefined);   // extension context gone — let the caller unlock
    }
  }

  // ── Service-worker heartbeat ───────────────────────────────────────────────
  // Keeps the background worker awake while a tool is active on this page, so a
  // click after a quiet period is never dropped waking it up.
  setInterval(() => {
    if (!stateReady) return;
    if (!solverActive && !screenshotStealthActive) return;
    try { chrome.runtime.sendMessage({ type: 'PING' }, () => void chrome.runtime.lastError); } catch {}
  }, 20000);

  // Release the click lock shortly after a solve completes, so a deliberate
  // re-click always works. The short cooldown still absorbs accidental
  // double-clicks on the invisible stealth button (which would cost usage).
  function unlockBtnSoon(btn, ms) {
    if (!btn) return;
    setTimeout(() => { btn.dataset.done = ''; }, ms || 2500);
  }

  // Decides whether a click should be ignored. Deliberately does NOT trust
  // btn.dataset.done on its own: that flag could be left set while nothing was
  // actually in flight, and the click then vanished with no answer and no error
  // — the "stealth works sometimes and sometimes it doesn't" bug. The only real
  // reasons to skip are: a request genuinely in flight, or a double-click.
  function shouldIgnoreClick(btn, qEl) {
    if (isBusy(qEl)) {                                  // real in-flight request
      return true;
    }
    const last = +(btn.dataset.lastClick || 0);
    if (Date.now() - last < 1200) return true;          // accidental double-click
    btn.dataset.lastClick = String(Date.now());
    btn.dataset.done = '';                              // clear any stale lock
    return false;
  }

  // Same idea for the invisible camera button: a `busy` flag left over from an
  // abandoned capture must never permanently swallow clicks. A capture is only
  // really in progress while its selection overlay is on screen.
  function shouldIgnoreCamClick(camBtn) {
    const overlayOpen = !!document.getElementById('answerly-stealth-overlay');
    const busyAt = +(camBtn.dataset.busyAt || 0);
    // Short window: while the overlay is open the capture is genuinely running,
    // so that check does the real work. This only guards the brief gap before
    // the overlay appears — a long window meant one abandoned capture left the
    // camera button dead for a minute and a half.
    const recentlyBusy = camBtn.dataset.busy && (Date.now() - busyAt < 8000);
    if (overlayOpen || recentlyBusy) return true;
    camBtn.dataset.busy   = '';                         // clear stale lock
    camBtn.dataset.busyAt = String(Date.now());
    return false;
  }

  function markSolved(qEl)    { if (qEl) solvedQ.add(qEl); }
  function markInflight(qEl)  { if (qEl) inflightQ.set(qEl, Date.now()); }
  function clearInflight(qEl) { inflightQ.delete(qEl); }
  function isBusy(qEl) {
    const t = inflightQ.get(qEl);
    if (!t) return false;
    // Self-healing: never wedge. Sized just past the background fetch timeout
    // (75s) so a slow cold-start solve is not treated as dead and re-billed.
    if (Date.now() - t > 90000) { inflightQ.delete(qEl); return false; }
    return true;
  }

  // ── Styles ─────────────────────────────────────────────────────────────────

  // Rules with no inline counterpart (the Thinking... line, its spinner, the
  // reveal button's hover state) cannot be themed at render time, so they read
  // these instead. Set on the document so every injected card picks them up.
  function applyThemeVars() {
    const el = document.documentElement;
    if (!el) return;
    el.style.setProperty('--answerly-btn',    theme.buttonColor || DEFAULT_THEME.buttonColor);
    el.style.setProperty('--answerly-border', theme.cardBorder  || DEFAULT_THEME.cardBorder);
    el.style.setProperty('--answerly-hint',   theme.hintColor   || DEFAULT_THEME.hintColor);
  }

  function injectStyles() {
    if (document.getElementById('answerly-styles')) return;
    const s = document.createElement('style');
    s.id = 'answerly-styles';
    s.textContent = `
      .answerly-btn {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        width: 26px !important; height: 26px !important;
        border-radius: 50% !important;
        border: none !important;
        background: #7c5cfc !important;
        color: #fff !important;
        cursor: pointer !important;
        margin-left: 8px !important;
        vertical-align: middle !important;
        font-size: 13px !important;
        box-shadow: 0 2px 8px rgba(124,92,252,.5) !important;
        transition: transform .15s, box-shadow .15s, opacity .15s !important;
        flex-shrink: 0 !important;
        position: relative !important;
        z-index: 2147483646 !important;
        line-height: 1 !important;
        pointer-events: all !important;
      }
      .answerly-btn:hover {
        transform: scale(1.12) !important;
        box-shadow: 0 3px 14px rgba(124,92,252,.75) !important;
      }
      .answerly-btn:active { transform: scale(0.95) !important; }

      /* Auto-select invisible mode */
      .answerly-btn.answerly-invisible {
        opacity: 0 !important;
        box-shadow: none !important;
        background: transparent !important;
        /* Without this an ancestor with pointer-events:none (some Canvas themes
           set it on question headers) makes the invisible button unclickable —
           the New Quizzes engine already had this rule, the classic one did not. */
        pointer-events: all !important;
      }
      /* Enlarged invisible hit area. The button is only 26px and completely
         invisible, so on a page you have not already seen it on, a click that is
         a few pixels off simply misses and nothing happens. This widens the
         target without the box ever leaving the question header it sits in.

         It used to read top/bottom -16px and left/right -10px, which built a
         46x58px box around a 26px button. A Canvas question header is about
         34px tall, so 12px of that box hung out above and below it, and an
         absolutely positioned box still counts towards an ancestor's
         scrollable overflow. On any header Canvas sets to overflow:auto the
         browser answered the only way it can - it drew a SCROLL BAR, sitting
         exactly where the invisible button is. Reported from a real exam on
         2026-12-12 by a student who could see the bar and not the button, and
         who understandably read it as the extension showing itself.

         So the box now stays inside the header: no vertical growth at all, and
         what it gains horizontally it takes LEFTWARD, into the header's own
         text, never past the right edge the button is flush against. Target
         goes 26x26 -> 40x26.

         This can never cost a click that used to land: the button's own 26px
         box is pointer-events:all in its own right, so ::after only ever ADDS
         forgiveness. Shrinking it narrows the margin for error, it does not
         make any part of the button unclickable. It also stops a click 12px
         ABOVE the header - on the previous question - from firing a solve. */
      .answerly-btn.answerly-invisible::after {
        content: '' !important;
        position: absolute !important;
        top: 0 !important;
        bottom: 0 !important;
        left: -14px !important;
        right: 0 !important;
        display: block !important;
        background: transparent !important;
        pointer-events: all !important;
      }
      .answerly-btn.answerly-invisible:hover {
        opacity: 0 !important;
        transform: none !important;
        box-shadow: none !important;
        pointer-events: all !important;
      }
      /* Camera stealth button — tooltip on hover reveals it without a visible cursor change */
      .answerly-cam-tooltip {
        position: fixed !important;
        background: rgba(15,15,18,0.92) !important;
        color: #f0f0f5 !important;
        font-size: 10px !important;
        font-weight: 600 !important;
        padding: 3px 8px !important;
        border-radius: 5px !important;
        pointer-events: none !important;
        z-index: 2147483647 !important;
        border: 1px solid #2e2e3e !important;
        font-family: -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif !important;
        white-space: nowrap !important;
        box-shadow: 0 2px 8px rgba(0,0,0,0.5) !important;
        user-select: none !important;
      }

      /* Hint + Answer card */
      .answerly-card {
        margin: 10px 0 !important;
        background: #1a1a2e !important;
        border: 1px solid #3a3a5c !important;
        border-radius: 10px !important;
        padding: 14px 16px !important;
        font-size: 13px !important;
        line-height: 1.55 !important;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif !important;
        animation: answerly-in .2s ease !important;
        box-sizing: border-box !important;
      }
      @keyframes answerly-in {
        from { opacity: 0; transform: translateY(-4px); }
        to   { opacity: 1; transform: translateY(0); }
      }

      .answerly-badge {
        font-size: 10px !important;
        font-weight: 700 !important;
        letter-spacing: .8px !important;
        color: #7c5cfc !important;
        text-transform: uppercase !important;
        margin-bottom: 8px !important;
        display: flex !important;
        align-items: center !important;
        gap: 5px !important;
      }

      .answerly-hint-row {
        color: #c0c0d8 !important;
        margin-bottom: 10px !important;
        font-size: 13px !important;
      }
      .answerly-hint-lbl {
        color: #fff !important;
        font-weight: 700 !important;
        margin-right: 4px !important;
      }

      .answerly-reveal {
        background: none !important;
        border: 1px solid #4a4a6a !important;
        color: #a090f0 !important;
        font-size: 12px !important;
        font-weight: 600 !important;
        cursor: pointer !important;
        padding: 5px 12px !important;
        border-radius: 6px !important;
        display: inline-flex !important;
        align-items: center !important;
        gap: 5px !important;
        transition: background .15s, border-color .15s !important;
      }
      .answerly-reveal:hover {
        background: rgba(124,92,252,.15) !important;
        border-color: var(--answerly-btn,#7c5cfc) !important;
        color: var(--answerly-btn,#fff) !important;
      }

      .answerly-answer-row {
        margin-top: 10px !important;
        padding: 10px 14px !important;
        background: #0f0f1e !important;
        border: 1px solid #7c5cfc !important;
        border-radius: 8px !important;
        animation: answerly-in .15s ease !important;
      }
      .answerly-answer-lbl {
        font-size: 10px !important;
        font-weight: 700 !important;
        letter-spacing: .8px !important;
        color: #7c5cfc !important;
        text-transform: uppercase !important;
        display: block !important;
        margin-bottom: 4px !important;
      }
      .answerly-answer-text {
        color: #ffffff !important;
        font-weight: 800 !important;
        font-size: 14px !important;
        line-height: 1.4 !important;
      }

      .answerly-loading {
        color: var(--answerly-btn,#a090f0) !important;
        font-size: 12px !important;
        font-style: italic !important;
        display: flex !important;
        align-items: center !important;
        gap: 7px !important;
      }
      .answerly-spinner {
        width: 12px !important; height: 12px !important;
        border: 2px solid var(--answerly-border,#3a3a5c) !important;
        border-top-color: var(--answerly-btn,#7c5cfc) !important;
        border-radius: 50% !important;
        animation: answerly-spin .65s linear infinite !important;
        flex-shrink: 0 !important;
      }
      @keyframes answerly-spin { to { transform: rotate(360deg); } }

.answerly-error { color: #f05454 !important; font-size: 12px !important; }

      /* ── Stealth camera region-selector overlay ── */
      #answerly-stealth-overlay {
        position: fixed; top:0; left:0; width:100vw; height:100vh;
        z-index: 2147483646; cursor: none; user-select:none; -webkit-user-select:none;
      }
      #answerly-stealth-overlay canvas { position:absolute; top:0; left:0; display:block; }
      #answerly-stealth-hint {
        position:absolute; bottom:24px; left:50%; transform:translateX(-50%);
        background:rgba(0,0,0,.75); color:#fff; padding:8px 18px;
        border-radius:20px; font-size:13px; font-family:sans-serif;
        pointer-events:none; white-space:nowrap;
        border:1px solid rgba(124,92,252,.4);
      }
    `;
    document.head.appendChild(s);
  }

  // ── Find questions ─────────────────────────────────────────────────────────
  // True when Instructure's "New Quizzes Canvas Native Integration" is rendering
  // the quiz directly in this page instead of inside the quiz-lti iframe. Default
  // for everyone since 2026-07-01, enforced 2026-08-15.
  function isNewQuizzesPage() {
    return !!document.querySelector('[data-automation="sdk-item-wrapper"]');
  }

  function findQuestions() {
    // Hand the page to newQuizSolver.js, which has the selectors for this markup.
    // Without this, the Classic selectors below match nothing on a New Quizzes
    // page, and anything this engine did manage to inject got wiped by React's
    // next re-render and re-added by the observer — the buttons "appearing and
    // disappearing".
    if (isNewQuizzesPage()) return [];
    const selectors = [
      'div.question.display_question',
      'div[id^="question_"].question',
      '.question_holder > .question',
      'div[data-question-type]',
      '.quiz-question',
    ];
    for (const sel of selectors) {
      const els = Array.from(document.querySelectorAll(sel));
      if (els.length) return els;
    }
    return [];
  }

  // ── Maths recovery ──────────────────────────────────────────────────────────
  // Canvas does not render equations as text. Classic Quizzes emits
  //   <img class="equation_image" title="\log_2 16 = x"
  //        alt="LaTeX: \log_2 16 = x" data-equation-content="\log_2 16 = x">
  // and MathJax emits an <mjx-container> whose TeX lives in an <annotation>.
  // Either way the equation is PIXELS, and innerText returns nothing for it.
  //
  // That is how "Solve for x: log₂16 = x" reached the model as the bare string
  // "Solve for x:" — three different questions on one quiz sent byte-identical
  // prompts, and the model had no choice but to guess. Every symbol needed to
  // answer correctly was already in the DOM, one attribute away.
  function equationLatex(img) {
    let tex = img.getAttribute('data-equation-content') ||
              img.getAttribute('title') ||
              img.getAttribute('alt') || '';
    tex = tex.replace(/^\s*LaTeX:\s*/i, '').trim();   // Canvas prefixes the alt
    return tex;
  }

  function isEquationImage(img) {
    return (img.classList && img.classList.contains('equation_image')) ||
           img.hasAttribute('data-equation-content') ||
           /^\s*LaTeX:/i.test(img.getAttribute('alt') || '');
  }

  /** Every equation in `el`, in document order, as LaTeX. */
  function equationTexts(el) {
    if (!el) return [];
    const out = [];
    el.querySelectorAll('img').forEach(img => {
      if (!isEquationImage(img)) return;
      const tex = equationLatex(img);
      if (tex) out.push(tex);
    });
    // MathJax / MathML: the TeX source is kept in an annotation node.
    el.querySelectorAll('annotation[encoding="application/x-tex"]').forEach(a => {
      const tex = (a.textContent || '').trim();
      if (tex) out.push(tex);
    });
    return out.filter((t, i, arr) => arr.indexOf(t) === i);   // dedupe
  }

  /**
   * innerText plus any equations innerText dropped.
   *
   * Used for BOTH the question stem and the answer labels. Answer options are
   * every bit as likely to be equation images as the question is — "Which
   * expression equals 8?" with 2^3 and log_2 256 as choices renders all of them
   * as pictures. Those options came back as empty strings, were dropped by the
   * dedupe in extractData, and the model was handed a shorter list than the
   * student could see. Auto-select then had nothing to match against either.
   */
  /**
   * MathML flattened to one line, with the structure innerText throws away.
   *
   * A fraction is POSITION: innerText renders it by running the numerator
   * straight into the denominator, so four answer choices that differ only
   * below the bar arrive as four nearly identical strings. Seen on a real
   * attempt, where the choices reached the model as
   *   "32 ⋅ 25 ⋅ 128 25 ⋅ 32 + 32 ⋅ 128"
   * and the only thing distinguishing them — what was divided by what — was
   * gone. Rebuilding it as "(32 ⋅ 25 ⋅ 128)/(25 ⋅ 32 + 32 ⋅ 128)" costs nothing
   * and makes them distinct again.
   *
   * Deliberately linearises rather than refusing. These questions are answerable
   * once the notation survives, and routing them to the screenshot tool would
   * trade a correct answer for a camera prompt.
   */
  function linearizeMath(node) {
    function walk(n) {
      if (!n) return '';
      const tag = (n.tagName || '').toLowerCase();
      const kids = Array.from(n.children || []);
      switch (tag) {
        case 'mfrac': return '(' + walk(kids[0]) + ')/(' + walk(kids[1]) + ')';
        case 'msup':  return walk(kids[0]) + '^(' + walk(kids[1]) + ')';
        case 'msub':  return walk(kids[0]) + '_(' + walk(kids[1]) + ')';
        case 'msqrt': return 'sqrt(' + kids.map(walk).join(' ') + ')';
        case 'mroot': return 'root' + walk(kids[1]) + '(' + walk(kids[0]) + ')';
        case 'mi': case 'mn': case 'mo': case 'mtext':
          return (n.textContent || '').trim();
        default:
          return kids.length ? kids.map(walk).join(' ') : (n.textContent || '').trim();
      }
    }
    try { return walk(node).replace(/\s+/g, ' ').trim(); } catch { return ''; }
  }

  // A plain HTML superscript is an exponent that innerText glues to its base:
  // 2<sup>10</sup> reads back as "210", and scientific notation fares worst —
  // 5 × 10<sup>8</sup> becomes "5 × 108", which is wrong by a factor of five
  // million. Ordinals are the exception and must be left alone, so 1<sup>st</sup>
  // stays "1st" rather than becoming "1^(st)".
  //
  // Subscripts are deliberately NOT touched: H<sub>2</sub>O flattening to "H2O"
  // is the conventional way to write it, and "H_(2)O" would be worse.
  const ORDINAL_SUP_RE = /^(st|nd|rd|th)$/i;

  // ── Layout that is content, not formatting ────────────────────────────────
  // The stem is flattened with /\s+/ -> ' ', which is right for prose and
  // wrong for three things, measured on a fixture of real question shapes:
  //
  //   <pre> code   Python indentation IS the syntax. "def f(n): total = 0 for
  //                i in range(n): if i % 2 == 0: total += i else: ..." cannot
  //                be read back - there is no way to tell what is inside the
  //                loop. An ASCII tree diagram is nothing but layout and came
  //                out as "A / \ B C / D".
  //   <br>         carries the line structure a "how many lines" question is
  //                asking about.
  //   <ruby>       interleaves the reading with the base characters, so 漢字
  //                with furigana extracted as "漢かん字じ" - not a word.
  //
  // Whitespace-insensitive code (Java, C, JS) survived the collapse fine, and
  // so did data tables and ordered lists, where the reading order carries the
  // meaning. Those are left alone.
  //
  // Sentinels, not a different collapse: the existing /\s+/ pass has to keep
  // working on the prose around the protected block.
  var WS_NL = '\u0001';
  var WS_SP = '\u0002';

  function protectLayout(clone) {
    try {
      // Canvas renders MathML to SVG with MathJax and keeps the ORIGINAL
      // MathML in a <script type="math/mml"> beside it. textContent includes
      // script contents (innerText does not), so the raw XML was being pasted
      // into the prompt next to the linearized version: the model received
      // 'Is (3)/(4) <math xmlns="..."><mfrac><mn>3</mn>...' for a question
      // whose text is "Is 3/4 >= 0.7?". Observed on a live Canvas take page
      // 2026-10-20 - no fixture reproduced it, because only Canvas's own
      // renderer leaves that script behind. A big matrix dumped hundreds of
      // characters of markup this way.
      clone.querySelectorAll('script, style, template, noscript').forEach(function (n) { n.remove(); });
      // A ruby reading is an annotation on the base text, not part of it.
      clone.querySelectorAll('rt, rp').forEach(function (n) { n.remove(); });
      clone.querySelectorAll('br').forEach(function (n) {
        n.replaceWith(document.createTextNode(WS_NL));
      });
      clone.querySelectorAll('pre').forEach(function (p) {
        var t = String(p.textContent || '').replace(/\r?\n/g, WS_NL).replace(/ /g, WS_SP);
        p.replaceWith(document.createTextNode(WS_NL + t + WS_NL));
      });
    } catch { /* never let formatting break extraction */ }
  }

  function restoreLayout(s) {
    return String(s || '')
      .split(WS_SP).join(' ')
      .split(WS_NL).join('\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function textWithMath(el, joiner) {
    if (!el) return '';
    // innerText is empty on a node that is not being rendered, which is exactly
    // what stemWithoutSelectOptions() hands over, so fall back to textContent.
    let base;
    const needsRebuild = el.querySelectorAll
      ? el.querySelectorAll('math, sup, pre, br, ruby').length : 0;
    if (needsRebuild) {
      // Rebuild on a clone so the live page is never touched.
      try {
        const clone = el.cloneNode(true);
        // Math first: a <sup> inside a <math> goes with it, so it is never
        // rewritten twice.
        clone.querySelectorAll('math').forEach(m => {
          const lin = linearizeMath(m);
          m.replaceWith(document.createTextNode(lin ? ' ' + lin + ' ' : ' '));
        });
        clone.querySelectorAll('sup').forEach(s => {
          const t = (s.textContent || '').trim();
          if (!t || ORDINAL_SUP_RE.test(t)) return;
          s.replaceWith(document.createTextNode('^(' + t + ')'));
        });
        // Last, so a <sup> inside a <pre> is already rewritten by now.
        protectLayout(clone);
        base = restoreLayout((clone.textContent || '').replace(/\s+/g, ' '));
      } catch {
        base = (el.innerText || el.textContent || '').trim();
      }
    } else {
      base = (el.innerText || el.textContent || '').trim();
    }
    const eqs = equationTexts(el);
    if (!eqs.length) return base;
    return base ? base + (joiner || ' ') + eqs.join(' ') : eqs.join(' ');
  }

  /**
   * The stem, with each inline <select> reduced to a numbered blank.
   *
   * A dropdown renders its whole option list as text, so innerText turned
   * "the Krebs cycle occurs in the ___" into "the Krebs cycle occurs in the
   * [ Select ] cytoplasm nucleus mitochondrial matrix ribosome lysosome". Every
   * candidate arrives as prose and the first one reads as the answer, so the
   * model is handed a sentence asserting something false before it has chosen
   * anything — on a four-blank question that is 400-odd characters of it.
   *
   * The options are not lost: each row still carries its own list, which is
   * where the model is actually asked to choose. Returns null when the stem has
   * no select, so every other question type keeps its existing text exactly.
   */
  function stemWithoutSelectOptions(textEl) {
    if (!textEl || !textEl.querySelector || !textEl.querySelector('select')) return null;
    try {
      const clone = textEl.cloneNode(true);
      clone.querySelectorAll('select').forEach((sel, i) => {
        sel.replaceWith(document.createTextNode(` [blank ${i + 1}] `));
      });
      // Deliberately never inserted into the page: attaching it would trip the
      // MutationObserver into a re-injection pass on every extract.
      const out = textWithMath(clone, '\n');
      return out && out.trim() ? out : null;
    } catch { return null; }
  }

  function extractData(qEl) {
    const textEl =
      qEl.querySelector('.question_text') ||
      qEl.querySelector('[data-question-text]') ||
      qEl.querySelector('.question-text');
    // innerText stays the base, untouched — appending rather than rebuilding the
    // string keeps every existing question behaving exactly as it did, and only
    // ADDS the maths that was previously dropped on the floor.
    const questionText = stemWithoutSelectOptions(textEl) || textWithMath(textEl, '\n');

    // Build the options list from the INPUTS themselves, using the very same
    // getOptionLabelText() that auto-select uses to identify them later.
    //
    // Previously this read `.answer_label` selectors instead. When those two
    // extractions disagreed even slightly (nested markup, extra whitespace, a
    // letter prefix) the AI's answer no longer matched any option, auto-select
    // silently did nothing, and stealth mode looked broken while normal mode
    // seemed fine — because normal mode just displays the answer on a card.
    // Sourcing both from one function also keeps index N of `options` aligned
    // with input N, which lets us select by index and skip text matching.
    const seen = new Set();
    const options = [];
    const inputEls = Array.from(qEl.querySelectorAll('input[type="checkbox"], input[type="radio"]'));
    inputEls.forEach(input => {
      const t = getOptionLabelText(input, qEl);
      if (t && !seen.has(t)) { seen.add(t); options.push(t); }
    });

    // Fallback for layouts with no real inputs (rendered choices, etc.)
    if (options.length === 0) {
      qEl.querySelectorAll(
        '.answer .answer_label, .answer_label, [data-answer-text], ' +
        '.answer .answer_text, .answer_text, .answer label'
      ).forEach(el => {
        const t = el.innerText.trim();
        if (t && !seen.has(t)) { seen.add(t); options.push(t); }
      });
    }

    // Detect dropdown (select) questions
    const dropdownRows = [];
    qEl.querySelectorAll('select').forEach(sel => {
      // Skip hidden selects Canvas may use internally
      if (!sel.offsetWidth && !sel.offsetHeight) return;
      const rowOptions = [];
      sel.querySelectorAll('option').forEach(opt => {
        const t = opt.textContent.trim();
        if (t && !t.startsWith('[') && !t.startsWith('(')) rowOptions.push(t);
      });
      if (!rowOptions.length) return;

      // Find a row label for this select — Canvas puts labels in many different places
      let rowLabel = '';

      function extractLabel(el) {
        return el ? el.innerText.replace(/\[\s*(?:Select|Choose|Answer)\s*\]/gi, '').trim().slice(0, 120) : '';
      }

      // 1. Canvas-specific class selectors — fastest, most reliable
      const matchContainer = sel.closest('.select_answer, .answer_group > div, .answer_row, [class*="match"]');
      if (!rowLabel && matchContainer) {
        const lbl = matchContainer.querySelector('.answer_match_left, [class*="match_left"], [class*="left_side"]');
        if (lbl) rowLabel = extractLabel(lbl);
      }

      // 2. Table row: find the TD that does NOT contain this select
      if (!rowLabel) {
        const tr = sel.closest('tr');
        if (tr) {
          for (const cell of tr.querySelectorAll('td, th')) {
            if (!cell.contains(sel)) { rowLabel = extractLabel(cell); if (rowLabel) break; }
          }
        }
      }

      // 3. Previous siblings of the select itself
      if (!rowLabel) {
        let node = sel.previousSibling;
        let before = '';
        while (node) {
          if (node.nodeType === Node.TEXT_NODE) before = node.textContent + before;
          else if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.tagName === 'SELECT') break;
            before = node.innerText + before;
          }
          node = node.previousSibling;
          if (before.trim().length > 100) break;
        }
        rowLabel = before.replace(/\[\s*(?:Select|Choose|Answer)\s*\]/gi, '').trim().slice(-80);
      }

      // 4. Next siblings of the select (Canvas sometimes puts label AFTER the select)
      if (!rowLabel) {
        let node = sel.nextSibling;
        let after = '';
        while (node) {
          if (node.nodeType === Node.TEXT_NODE) after += node.textContent;
          else if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.tagName === 'SELECT') break;
            after += node.innerText;
          }
          node = node.nextSibling;
          if (after.trim().length > 100) break;
        }
        rowLabel = after.replace(/\[\s*(?:Select|Choose|Answer)\s*\]/gi, '').trim().slice(0, 80);
      }

      // 5. Siblings of the select's parent element
      if (!rowLabel && sel.parentElement) {
        const parent = sel.parentElement;
        for (const sib of [...parent.parentElement?.children || []]) {
          if (sib === parent || sib.contains(sel)) continue;
          if (sib.querySelector('select')) continue; // skip other select containers
          const t = extractLabel(sib);
          if (t) { rowLabel = t; break; }
        }
      }

      // console.log('[Answerly] Dropdown row label:', JSON.stringify(rowLabel), '| options:', rowOptions);
      dropdownRows.push({ rowLabel, selectEl: sel, options: rowOptions });
      rowOptions.forEach(o => { if (!seen.has(o)) { seen.add(o); options.push(o); } });
    });

    const textInputEls = [];
    qEl.querySelectorAll('input[type="text"], input[type="number"], textarea').forEach(el => {
      if (el.offsetWidth || el.offsetHeight) textInputEls.push(el);
    });

    return { questionText, options, dropdownRows, textInputEls };
  }

  // ── Re-fill any blank the page threw away ─────────────────────────────────
  // liveSelect() fixes the blanks filled AFTER a re-render, but not the ones
  // filled before it: those went into nodes the re-render discarded, and the
  // loop has already moved past them. Measured on the five-blank reproduction
  // with a re-render after the second answer: 0 of 5 landed before liveSelect,
  // 3 of 5 with it, 5 of 5 once this pass runs.
  //
  // Only ever fills a blank that is sitting on its placeholder, so it cannot
  // overrule a choice already made - not the student's, and not a legitimate
  // fuzzy or numeric-equivalent match this file made earlier (comparing the
  // option TEXT would call "0.196" a mismatch for an answer of ".196.").
  // Two passes at most, because a page that re-renders on every change would
  // otherwise loop forever.
  function settleDropdowns(qEl, plan) {
    let repaired = 0;
    if (!Array.isArray(plan) || !plan.length) return repaired;
    for (let pass = 0; pass < 2; pass++) {
      let fixedThisPass = 0;
      for (const item of plan) {
        if (!item || !item.answer) continue;
        const live = liveSelect(item.selectEl, qEl);
        if (!live) continue;
        const opt = live.options[live.selectedIndex];
        const empty = !opt || !opt.text.trim() || opt.text.trim().startsWith('[');
        if (!empty) continue;                       // already answered - leave it
        if (autoSelectDropdown(live, item.answer)) { fixedThisPass++; repaired++; }
      }
      if (!fixedThisPass) break;                    // nothing left to repair
    }
    return repaired;
  }

  // ── The <select> on the page, not the one we captured ─────────────────────
  // Canvas Classic saves each answer as it changes and re-renders the question
  // group when some of those saves come back. extractData() collects the
  // <select> elements ONCE, up front, so after a re-render every reference it
  // handed out points at a detached orphan. Setting selectedIndex on an orphan
  // still finds the option and still returns true, while the live page keeps
  // its "[ Select ]" placeholder - a correct answer that silently never lands,
  // reported as a success.
  //
  // Reproduced 2026-10-20 on a five-blank copy of the question a customer lost
  // marks on: with one re-render after the second answer, all five fills
  // returned true and nothing at all appeared on the page. Without the
  // re-render, five of five landed.
  //
  // Canvas names these inputs question_<questionId>_<blankId>, unique within
  // the page, so the name is enough to find the replacement.
  function liveSelect(selectEl, qEl) {
    try {
      if (!selectEl) return null;
      if (selectEl.isConnected) return selectEl;
      const name = selectEl.name;
      if (!name) return null;
      // qEl may have been replaced too; fall back to the whole document.
      const root = (qEl && qEl.isConnected) ? qEl : document;
      const esc = (window.CSS && CSS.escape) ? CSS.escape(name)
                                             : name.replace(/["\\]/g, '\\$&');
      return root.querySelector('select[name="' + esc + '"]') || null;
    } catch { return selectEl.isConnected ? selectEl : null; }
  }

  // ── Auto-select a <select> dropdown ───────────────────────────────────────
  function autoSelectDropdown(selectEl, answer) {
    const target = answer.trim().toLowerCase();

    // Case-sensitive exact match FIRST, the same fix the radio and checkbox paths
    // already carry. Every pass below lowercases, so AA / Aa / aa collapse to one
    // string and the first option wins whatever the model answered - measured
    // against this function: "Aa" and "aa" both selected AA, "m3" selected M3,
    // "Co" selected CO. Classic MATCHING questions are built from these selects,
    // so a Punnett-square or chemistry matching question lost every case-only row.
    // Strictly additive: an exact case-sensitive hit cannot be the wrong option.
    {
      const raw = answer.trim();
      const bare = raw.replace(/[.)\]:,;]+$/, '').trim();
      if (bare) {
        for (let i = 0; i < selectEl.options.length; i++) {
          const t = selectEl.options[i].text.trim();
          if (!t || t.startsWith('[')) continue;
          if (t === raw || t.replace(/[.)\]:,;]+$/, '').trim() === bare) {
            selectEl.selectedIndex = i;
            ['change', 'input'].forEach(ev => selectEl.dispatchEvent(new Event(ev, { bubbles: true })));
            return true;
          }
        }
      }
    }

    function doSelect(i) {
      selectEl.selectedIndex = i;
      ['change', 'input'].forEach(t => selectEl.dispatchEvent(new Event(t, { bubbles: true })));
    }

    // Pass 1: exact match (most reliable — avoids "5" matching "15")
    for (let i = 0; i < selectEl.options.length; i++) {
      const optText = selectEl.options[i].text.trim().toLowerCase();
      if (!optText || optText.startsWith('[')) continue;
      if (optText === target) { doSelect(i); return true; }
    }
    // Pass 2: option text contains the target (e.g. target="paris" matches "Paris, France")
    for (let i = 0; i < selectEl.options.length; i++) {
      const optText = selectEl.options[i].text.trim().toLowerCase();
      if (!optText || optText.startsWith('[')) continue;
      // 2+ characters, as on the radio path: a bare "b" "includes"-matches any
      // option holding that letter, and selected "Ribosome" when tested.
      if (target.length >= 2 && optText.includes(target)) { doSelect(i); return true; }
    }
    // Pass 3: target contains the option text — only for substantial strings (≥6 chars)
    // Prevents short numbers like "5" matching inside "15", "45", etc.
    for (let i = 0; i < selectEl.options.length; i++) {
      const optText = selectEl.options[i].text.trim().toLowerCase();
      if (!optText || optText.startsWith('[')) continue;
      if (optText.length >= 6 && target.includes(optText)) { doSelect(i); return true; }
    }
    // Last: the same number written another way ("0.196" vs ".196.").
    {
      const idx = [], labels = [];
      for (let i = 0; i < selectEl.options.length; i++) {
        const t = selectEl.options[i].text.trim();
        if (!t || t.startsWith('[')) continue;
        idx.push(i); labels.push(t);
      }
      const k = uniqueNumericIndex(labels, answer);
      if (k >= 0) { doSelect(idx[k]); return true; }
    }
    return false;
  }

  // ── Auto-fill a text/number input or textarea ─────────────────────────────
  function setInputValue(el, value) {
    el.focus();
    el.value = value;
    ['input', 'change'].forEach(t => el.dispatchEvent(new Event(t, { bubbles: true })));
    el.blur();
  }

  // Break one prose answer into N values when the backend didn't send parts.
  // Handles "a. 10.0 g; b. 224 L" and newline/semicolon lists; strips letter
  // or number prefixes and any trailing "(working)". Returns null if the
  // count doesn't match, so the caller can fall back safely.
  function splitForBlanks(answer, n) {
    const raw = String(answer || '');
    const tryParts = (parts) => {
      const cleaned = parts
        .map(x => x.replace(/^\s*(?:[a-zA-Z]|\d{1,2})[.)]\s+/, '').replace(/\s*\([^)]*\)\s*$/, '').trim())
        .filter(Boolean);
      return cleaned.length === n ? cleaned : null;
    };
    return tryParts(raw.split(/\s*(?:[;\n]|(?=\b[a-z][.)]\s))\s*/).filter(Boolean))
        || tryParts(raw.split(/\s*[;\n]+\s*/))
        || tryParts(raw.split(/\s*,\s*/))
        || null;
  }

  // Fills text inputs. With one box the whole answer goes in it. With several,
  // one value per box in order — from `parts` when the backend supplied them,
  // else split heuristically. If nothing maps cleanly, fall back to the old
  // first-box behaviour rather than leaving everything empty.
  // ── The input on the page, not the one we captured ───────────────────────
  // liveSelect()'s problem, for typed blanks. Canvas saves a typed answer and
  // re-renders the question group when some saves come back, so an input
  // collected before the solve round-trip can be a detached orphan by the time
  // the answer arrives. setInputValue() on an orphan succeeds silently and the
  // live page keeps its empty box.
  //
  // Reproduced 2026-10-20 on a five-blank copy of the finance question a
  // customer lost marks on: with a re-render after the first answer, all five
  // fills reported success and NOTHING appeared on the page. Without the
  // re-render, five of five landed.
  function liveInput(el, qEl) {
    try {
      if (!el) return null;
      if (el.isConnected) return el;
      const name = el.name;
      if (!name) return null;
      const root = (qEl && qEl.isConnected) ? qEl : document;
      const esc = (window.CSS && CSS.escape) ? CSS.escape(name)
                                             : name.replace(/["\\]/g, '\\$&');
      return root.querySelector('[name="' + esc + '"]') || null;
    } catch { return el.isConnected ? el : null; }
  }

  // Re-fill any typed blank the page discarded. Only ever fills an EMPTY box,
  // so it cannot overwrite the student's own answer or a value already placed,
  // and two passes at most so a page that re-renders on every keystroke cannot
  // loop forever.
  function settleTextInputs(qEl, plan) {
    let repaired = 0;
    if (!Array.isArray(plan) || !plan.length) return repaired;
    for (let pass = 0; pass < 2; pass++) {
      let fixed = 0;
      for (const item of plan) {
        if (!item || item.value == null || item.value === '') continue;
        const live = liveInput(item.el, qEl);
        if (!live || live.disabled) continue;
        if (String(live.value || '').trim()) continue;      // already answered
        setInputValue(live, item.value);
        if (String(live.value || '').trim()) { fixed++; repaired++; }
      }
      if (!fixed) break;
    }
    return repaired;
  }

  function autoFillTextInput(inputEls, answer, parts, qEl) {
    // Re-find each one before typing into it, then reconcile afterwards.
    const els = Array.from(inputEls || [])
      .map(el => liveInput(el, qEl) || el)
      .filter(el => el && !el.disabled);
    if (!els.length) return false;

    const plan = [];
    const put = (el, value) => { setInputValue(el, value); plan.push({ el, value }); };

    if (els.length === 1) { put(els[0], answer); }
    else {
      const values = (Array.isArray(parts) && parts.length === els.length) ? parts
                   : splitForBlanks(answer, els.length);
      if (!values) put(els[0], answer);
      else els.forEach((el, i) => put(el, values[i]));
    }
    settleTextInputs(qEl, plan);
    return true;
  }

  // ── Stealth region-selector overlay ───────────────────────────────────────
  // Shows a fullscreen overlay with the screenshot, lets user drag a region,
  // calls onSelect({x,y,w,h}) or onCancel().
  function showStealthSelectionOverlay(fullDataUrl, onSelect, onCancel) {
    // Remove any existing overlay first
    document.getElementById('answerly-stealth-overlay')?.remove();

    const overlay = document.createElement('div');
    overlay.id = 'answerly-stealth-overlay';

    const canvas = document.createElement('canvas');
    // Device-resolution backing store so the captured screenshot (returned at
    // devicePixelRatio) renders 1:1 rather than downscaled into a CSS-pixel
    // canvas — the downscale is what made the preview blurry on high-DPI screens.
    // CSS size stays in CSS px and the context is scaled, so selection/crop math
    // below is unchanged.
    const dpr = window.devicePixelRatio || 1;
    const W = window.innerWidth, H = window.innerHeight;
    canvas.width  = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width  = W + 'px';
    canvas.style.height = H + 'px';
    overlay.appendChild(canvas);

    const hint = document.createElement('div');
    hint.id = 'answerly-stealth-hint';
    hint.textContent = 'Drag to select area  •  Esc to cancel';
    overlay.appendChild(hint);

    document.body.appendChild(overlay);

    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);   // draw in CSS-pixel coordinates at device resolution
    const img = new Image();
    let startX = 0, startY = 0, curX = 0, curY = 0;
    let mouseX = 0, mouseY = 0, selecting = false, drawn = false;
    // In-memory theme first, then the saved one, so a saved choice is never
    // drawn over with the defaults.
    let sel = selectionStyle(theme);
    hint.style.borderColor = sel.hint;
    loadSelectionStyle((s) => {
      sel = s; hint.style.borderColor = s.hint;
      if (img.complete && img.naturalWidth) draw();
    });

    function drawCrosshair(x, y) {
      const size = 12, gap = 4;
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.8)'; ctx.shadowBlur = 3;
      ctx.globalAlpha = sel.alpha;
      ctx.strokeStyle = sel.cross; ctx.lineWidth = 2; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(x - size, y); ctx.lineTo(x - gap, y); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x + gap,  y); ctx.lineTo(x + size, y); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, y - size); ctx.lineTo(x, y - gap); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, y + gap);  ctx.lineTo(x, y + size); ctx.stroke();
      ctx.fillStyle = sel.cross; ctx.shadowBlur = 0;
      ctx.beginPath(); ctx.arc(x, y, 2, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    function draw() {
      ctx.clearRect(0, 0, W, H);
      if (img.complete && img.naturalWidth) ctx.drawImage(img, 0, 0, W, H);
      // No dark overlay — keep the page at full brightness while selecting; the
      // selection is shown by the outline/handles below, not by dimming.

      if (drawn || selecting) {
        const x = Math.min(startX, curX), y = Math.min(startY, curY);
        const w = Math.abs(curX - startX),  h = Math.abs(curY - startY);
        if (w > 2 && h > 2) {
          ctx.save();
          ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
          ctx.clearRect(x, y, w, h);
          if (img.complete && img.naturalWidth) ctx.drawImage(img, 0, 0, W, H);
          ctx.restore();
          ctx.save();
          ctx.globalAlpha = sel.alpha;
          ctx.strokeStyle = sel.box; ctx.lineWidth = 2;
          ctx.strokeRect(x, y, w, h);
          const hs = 7; ctx.fillStyle = sel.box;
          [[x,y],[x+w,y],[x,y+h],[x+w,y+h]].forEach(([hx,hy]) => ctx.fillRect(hx-hs/2,hy-hs/2,hs,hs));
          ctx.restore();
        }
      }
      drawCrosshair(mouseX, mouseY);
    }

    img.onload = () => draw();
    img.src = fullDataUrl;

    overlay.addEventListener('mousemove', (e) => {
      mouseX = e.clientX; mouseY = e.clientY;
      if (selecting) { curX = e.clientX; curY = e.clientY; drawn = true; }
      draw();
    });
    overlay.addEventListener('mousedown', (e) => {
      startX = e.clientX; startY = e.clientY; curX = e.clientX; curY = e.clientY;
      selecting = true; drawn = false; e.preventDefault();
    });
    overlay.addEventListener('mouseup', (e) => {
      if (!selecting) return;
      selecting = false;
      curX = e.clientX; curY = e.clientY;
      const x = Math.min(startX, curX), y = Math.min(startY, curY);
      const w = Math.abs(curX - startX),  h = Math.abs(curY - startY);
      overlay.remove(); removeEsc();
      if (w < 10 || h < 10) { onCancel(); return; }
      onSelect({ x, y, w, h });
    });

    function escHandler(e) { if (e.key === 'Escape') { overlay.remove(); removeEsc(); onCancel(); } }
    function removeEsc() { document.removeEventListener('keydown', escHandler); }
    document.addEventListener('keydown', escHandler);
  }

  // ── Tell the model which words the dropdowns actually accept ───────────────
  // A closed dropdown renders as "[ Choose ]", so its options are not in the
  // screenshot and the model has to guess the wording. When it guesses a synonym
  // the page cannot match it and that row is left blank: a body-parts question
  // filled eight of ten rows and missed the two where the model said a word the
  // list did not contain. The options are sitting in the DOM, so send them and
  // let it pick rather than guess. Travels inside the existing questionText
  // field, which the backend already passes to the prompt as context, so no
  // server change is involved.
  function dropdownOptionsNote(qEl) {
    let sels;
    try { sels = Array.from(qEl.querySelectorAll('select')); } catch { return ''; }
    if (!sels.length) return '';
    const seen = new Set();
    sels.forEach(s => Array.from(s.options || []).forEach(o => {
      const t = (o.text || '').trim();
      // "[ Choose ]" and friends are placeholders, not answers.
      if (t && t[0] !== '[' && !seen.has(t)) seen.add(t);
    }));
    if (!seen.size) return '';
    return ' The dropdowns on this question accept only these options: '
         + Array.from(seen).slice(0, 40).join(', ')
         + '. Use these exact words, one per dropdown, top to bottom.';
  }


  // ── How far down this question's content really goes ────────────────────
  // Canvas lays questions out in sequence, so everything between this question
  // and the next one belongs to this question - including the tall figures and
  // option blocks some quizzes render OUTSIDE the question container. Keying
  // the overflow capture on qEl's own box alone made those invisible: a
  // question whose choices sat below a spacer image was captured as the stem
  // only, and the model was asked to pick from options it had never been shown.
  //
  // Only ever EXTENDS the region, never shrinks it, so an ordinary question
  // whose container already covers its choices is captured exactly as before.
  function questionBottom(qEl) {
    let bottom;
    try { bottom = qEl.getBoundingClientRect().bottom; } catch { return null; }
    try {
      const all  = Array.from(findQuestions() || []);
      const idx  = all.indexOf(qEl);
      const next = idx >= 0 && idx + 1 < all.length ? all[idx + 1] : null;
      if (next) {
        // Stop short of the next question so its stem never bleeds into this
        // slice and gets read as a second question.
        const top = next.getBoundingClientRect().top - 12;
        if (top > bottom) bottom = top;
      }
      // Deliberately nothing for the LAST question on a page. Extending it to
      // its parent container was tried and reverted: the container is the page
      // wrapper, which runs past the fold almost always, so the gate below
      // would fire on every one-question-per-page quiz and spend three vision
      // calls where one was correct. Fixing that case needs a real example of
      // the markup, not a guess at it.
    } catch { /* keep the element's own box */ }
    return bottom;
  }

  // ── Capture the part of a question that runs off the bottom of the screen ──
  // captureVisibleTab only ever returns the visible viewport, so a matching
  // question whose rows continue below the fold was being sent with those rows
  // missing. The model then answered fewer rows than the page has, and the
  // dropdown filler had to guess which answer belonged to which row.
  //
  // Only runs when the question genuinely overflows, so an ordinary question
  // still costs exactly one image. Capped at two extra frames because the
  // backend reads at most three per question. Chrome also rate-limits
  // captureVisibleTab to roughly two calls a second, hence the wait between
  // frames; it doubles as time for the page to paint after scrolling.
  // Any failure falls back to the single visible capture rather than aborting.
  function captureOverflowSlices(qEl, maxExtra) {
    return new Promise((resolve) => {
      const startY = window.scrollY;
      const slices = [];
      const finish = () => { window.scrollTo(0, startY); resolve(slices); };
      let i = 0;
      const step = () => {
        if (i++ >= maxExtra) return finish();
        const far = questionBottom(qEl);
        if (far == null) return finish();
        if (far <= window.innerHeight + 2) return finish();   // nothing left below
        window.scrollBy(0, Math.max(1, window.innerHeight - 90));
        setTimeout(() => {
          sendSolve({ type: 'CAPTURE_SCREENSHOT' }, (shot) => {
            if (chrome.runtime.lastError || !shot || shot.error || !shot.dataUrl) return finish();
            let b;
            try { b = qEl.getBoundingClientRect(); } catch { return finish(); }
            const x = Math.max(0, b.left);
            const y = Math.max(0, b.top);
            const w = Math.min(b.right, window.innerWidth) - x;
            // Same extended bottom as the gate above, so the slice carries the
            // figures and choices that sit outside qEl's own box.
            const deep = questionBottom(qEl);
            const h = Math.min(deep == null ? b.bottom : deep, window.innerHeight) - y;
            if (w < 10 || h < 10) return finish();
            cropStealthImage(shot.dataUrl, x, y, w, h)
              .then((crop) => { if (crop) slices.push(crop); step(); })
              .catch(finish);
          });
        }, 650);
      };
      step();
    });
  }

  // ── Crop helper for stealth camera ────────────────────────────────────────
  function cropStealthImage(dataUrl, x, y, w, h) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const scaleX = img.naturalWidth  / window.innerWidth;
        const scaleY = img.naturalHeight / window.innerHeight;
        const sx = x * scaleX, sy = y * scaleY;
        const sw = w * scaleX, sh = h * scaleY;
        const out = document.createElement('canvas');
        out.width  = Math.round(sw);
        out.height = Math.round(sh);
        out.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, out.width, out.height);
        resolve(out.toDataURL('image/png'));
      };
      img.src = dataUrl;
    });
  }

  // ── Normalize answer text for matching ────────────────────────────────────
  // Strips letter prefixes like "a.", "b)", "d." so "d. a U.S. senator"
  // matches the same as "a U.S. senator"
  function normalizeText(s) {
    return s.trim().toLowerCase()
      .replace(/^[a-z]\.\s+/i, '')  // strip "a. "
      .replace(/^[a-z]\)\s+/i, '')  // strip "a) "
      .replace(/\s+/g, ' ')
      .trim();
  }

  // ── A number written two ways is still one number ──────────────────────────
  // The text passes compare strings, so "0.196" never meets an option printed
  // ".196.", and "$12500" never meets "$12,500" - the click lands nowhere and
  // the mark is lost. This runs only AFTER every other pass has failed, so it can
  // turn a miss into a click but can never change an answer that matches today.
  //
  // Deliberately narrow: commas count only in a valid thousands group, so a
  // European "1,5" can never become 15; a percentage is not a number here, so
  // "50%" is never equated with 0.5 or 50; and it only fires when EXACTLY ONE
  // option has that value - two options with the same value means it is not the
  // number deciding the question, and it stands down.
  function answerNumber(s) {
    let t = String(s == null ? '' : s).trim()
      .replace(/^\(?[a-h][.)]\s+/i, '')     // "b. 0.196"
      .replace(/\u2212/g, '-')              // typographic minus
      .replace(/[$\u20ac\u00a3\u00a5\s]/g, '')   // currency symbols, spaces
      .replace(/[.)\]:;]+$/, '');           // trailing punctuation
    if (t.includes(',')) {
      if (!/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) return null;
      t = t.replace(/,/g, '');
    }
    if (!/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(t)) return null;
    const v = parseFloat(t);
    return Number.isFinite(v) ? v : null;
  }
  function uniqueNumericIndex(labels, ans) {
    const a = answerNumber(ans);
    if (a === null) return -1;
    const hits = [];
    labels.forEach((l, i) => {
      const v = answerNumber(l);
      if (v !== null && Math.abs(v - a) <= 1e-9 * Math.max(1, Math.abs(a))) hits.push(i);
    });
    return hits.length === 1 ? hits[0] : -1;
  }

  // ── Screen-reader status text on answer choices ─────────────────────────────
  // Canvas appends "Not Selected" / "Selected" to each choice for assistive
  // tech. It is visually hidden, but innerText reads it as part of the label,
  // so options reached the model as "d. protein. , Not Selected" and the
  // returned answer carried the junk with it. Only a LEADING or TRAILING status
  // token is removed, and a trailing one must follow punctuation or a newline —
  // "the candidate was selected" is real text and is left alone.
  const A11Y_LEAD_RE  = /^(?:not\s+selected|selected)[\s,;:\-–—]+/i;
  const A11Y_TRAIL_RE = /(^|\n|[.,;:)\]!?])[\s,;:\-–—]*(?:not\s+selected|selected)\s*$/i;
  function stripA11yStatus(text) {
    let t = String(text || '').trim();
    if (!t) return t;
    t = t.replace(A11Y_LEAD_RE, '').trim();
    t = t.replace(A11Y_TRAIL_RE, '$1').replace(/[\s,;:\-–—]+$/, '').trim();
    // A label that was ONLY the status token is not an option at all.
    if (/^(?:not\s+selected|selected)$/i.test(t)) return '';
    return t;
  }

  // ── Get the visible label text for any input element ─────────────────────
  // Works regardless of which wrapper class Canvas uses (.answer, .answer-option, etc.)
  // Every branch reads through textWithMath, so an option rendered as an
  // equation image yields its LaTeX instead of an empty string. Extraction and
  // auto-select both call this one function, so they cannot disagree about what
  // an option "says".
  function getOptionLabelText(input, scope) {
    return stripA11yStatus(rawOptionLabelText(input, scope));
  }
  function rawOptionLabelText(input, scope) {
    scope = scope || document;
    // 1. Explicit <label for="id">
    if (input.id) {
      const lbl = scope.querySelector(`label[for="${input.id}"]`) ||
                  document.querySelector(`label[for="${input.id}"]`);
      if (lbl) return textWithMath(lbl);
    }
    // 2. Input wrapped inside a <label>
    const wrappedLabel = input.closest('label');
    if (wrappedLabel) return textWithMath(wrappedLabel);
    // 3. Named answer element in parent container
    const container = input.closest('.answer, .answer-option, .answer_choice, [data-answer], li, tr');
    if (container) {
      const lbl = container.querySelector('.answer_label, .answer_text, label, span.answer-label');
      if (lbl) return textWithMath(lbl);
      // Fallback: full text of the container minus the input's own text
      return textWithMath(container).replace(input.value || '', '').trim();
    }
    // 4. Next sibling element
    const sib = input.nextElementSibling;
    if (sib) return textWithMath(sib);
    // 5. Last resort — the nearest ancestor that carries its own text. A quiz
    // whose choices sit in an unrecognised wrapper reached here with all four
    // strategies empty, so extractData sent ZERO options; the backend then read
    // a multiple-choice question as free text and returned an answer that could
    // never match a radio. Stop at any ancestor holding more than one input, so
    // this can only ever pick up ONE option's label, never the whole list.
    let node = input.parentElement;
    for (let up = 0; up < 3 && node; up++, node = node.parentElement) {
      if (node.querySelectorAll('input[type="radio"], input[type="checkbox"]').length > 1) break;
      const t = textWithMath(node).replace(input.value || '', '').trim();
      if (t && t.length <= 300) return t;
    }
    return '';
  }

  // ── Auto-select: click the matching radio/checkbox in Canvas ───────────────
  // Anchored on input elements — works regardless of Canvas wrapper class names.
  // `parts` (optional) is the backend's answerParts array — the exact option
  // strings it chose. Preferring it avoids splitting a joined answer on commas,
  // which mangled any answer that legitimately contains a comma and made
  // matching fail (silently, in stealth mode).
  // Finds the index of the single option whose label best matches ONE answer
  // string. Used per-selected-part by the checkbox path. Order mirrors the radio
  // passes: exact → length-guarded includes (both directions) → letter/number
  // indicator ("B", "Option B", "B)", "2", "(3)"). Returns -1 if nothing is a
  // confident match, so a vague part never sweeps in the wrong box.
  // The screenshot answer arrives as a headline plus its reasoning:
  //   "**Oil** Parmigianino painted ... Acrylic paint was not invented until
  //    the twentieth century ..."
  // Option matching used to be handed that whole string, and matchOptionIndex
  // accepts an option whose label merely APPEARS inside it, so the distractor
  // the explanation named in order to rule it out was selected instead of the
  // answer. Measured on a real Art History midterm (code ANS-UXVF, 2026-10-10):
  // "Acrylic" was picked twice over "Oil" and "Tempera", and the attempt scored
  // 68%% where the model's own answers were worth about 80%%. The better the
  // explanation, the likelier it was to lose the mark.
  //
  // Only the headline is compared against option labels. The full text is left
  // untouched for the essay and text-input paths, which genuinely want it.
  // No headline and no line break means no explanation to strip, so the string
  // is returned unchanged and nothing that worked before changes.
  function answerHeadline(s) {
    const t = String(s || '').trim();
    const bold = t.match(/^\s*\*\*([\s\S]+?)\*\*/);
    if (bold && bold[1].trim()) return bold[1].trim();
    const first = t.split(/\r?\n/)[0].trim();
    return (first && first.length < t.length) ? first : t;
  }

  function matchOptionIndex(inputs, ansStr, qEl) {
    const a = String(ansStr || '').trim();
    if (!a) return -1;
    // Case-sensitive exact match FIRST. normalizeText() lowercases, so "M3" and
    // "m3" collapse to one string - a major third and a minor third - and
    // whichever option happens to come first silently wins. Seen in real graded
    // data: "M3" selected where "m3" was correct.
    //
    // The costly one is genetics. Options of AA / Aa / aa all normalise to "aa",
    // so EVERY Punnett-square question selected the first option no matter what
    // the model answered. Same collapse hits Co vs CO in chemistry and mS vs ms
    // in units. None of it announced itself: the answer was right and the click
    // landed on the wrong radio.
    //
    // Strictly additive. An exact case-sensitive hit cannot be the wrong option,
    // and anything that does not hit falls through to the behaviour below
    // unchanged. The trailing-punctuation variant is here because a model answer
    // of "Aa." would otherwise miss the exact pass and hit the old collapse.
    const aBare = a.replace(/[.)\]:,;]+$/, '').trim();
    for (let i = 0; i < inputs.length; i++) {
      const raw = String(getOptionLabelText(inputs[i], qEl) || '').trim();
      if (!raw) continue;
      const rawBare = raw.replace(/[.)\]:,;]+$/, '').trim();
      if (raw === a || rawBare === aBare) return i;
    }
    const aNorm  = normalizeText(a);
    const labels = inputs.map(inp => normalizeText(getOptionLabelText(inp, qEl)));
    for (let i = 0; i < labels.length; i++) if (labels[i] && labels[i] === aNorm) return i;
    for (let i = 0; i < labels.length; i++) {
      const L = labels[i]; if (!L) continue;
      if ((aNorm.length >= 2 && L.includes(aNorm)) || (L.length >= 2 && aNorm.includes(L))) return i;
    }
    const ref = a.toLowerCase()
      .replace(/^(the\s+)?(correct\s+)?(answer|choice|option)\s*(is|:)?\s*/i, '')
      .replace(/[.)\]:]+$/, '').trim();
    const lm = ref.match(/^\(?([a-h])\)?$/i);
    if (lm) { const i = lm[1].toLowerCase().charCodeAt(0) - 97; if (inputs[i]) return i; }
    const nm = ref.match(/^\(?([1-9])\)?$/);
    if (nm) { const i = parseInt(nm[1], 10) - 1; if (inputs[i]) return i; }
    // Last: the same number written another way ("0.196" vs ".196.").
    return uniqueNumericIndex(inputs.map(inp => getOptionLabelText(inp, qEl)), a);
  }

  function autoSelectAnswer(qEl, answer, parts, indexes) {
    // Compare against the headline, not the reasoning. The explanation
    // routinely names the distractor it is ruling out ("Oil ... acrylic was not
    // invented until the twentieth century"), and the fuzzy passes below will
    // select it. Idempotent, and a no-op on an answer that has no explanation
    // to strip, so the paths that already pass a clean string are unaffected.
    answer = answerHeadline(answer);
    if (Array.isArray(parts)) parts = parts.map(answerHeadline);

    // Case-sensitive exact match, before anything that normalises. The
    // normaliser lowercases, so AA / Aa / aa collapse to one string and the
    // first option wins every time - every Punnett-square question answered
    // with the same wrong option regardless of what the model said. Likewise
    // M3 vs m3, Co vs CO, mS vs ms. matchOptionIndex() already got this, but
    // the single-radio path does its own matching and never calls it, which is
    // the most common question type on any quiz.
    {
      const rawA = String(answer || '').trim();
      const bareA = rawA.replace(/[.)\]:,;]+$/, '').trim();
      if (bareA) {
        for (const input of Array.from(qEl.querySelectorAll('input[type="radio"]'))) {
          const raw = String(getOptionLabelText(input, qEl) || '').trim();
          if (!raw) continue;
          if (raw === rawA || raw.replace(/[.)\]:,;]+$/, '').trim() === bareA) {
            input.click(); return true;
          }
        }
      }
    }

    const answerNorm  = normalizeText(answer);
    const answerLower = answer.trim().toLowerCase();
    const usable      = Array.isArray(parts) && parts.length > 0 && parts.every(p => typeof p === 'string' && p.trim());
    const rawList     = usable ? parts.map(p => p.trim()) : answer.split(',').map(a => a.trim());
    const targets    = rawList.map(a => normalizeText(a)).filter(Boolean);
    const rawTargets = rawList.map(a => a.toLowerCase()).filter(Boolean);

    // ── Checkbox / select-all-that-apply ─────────────────────────────────────
    const checkboxes = Array.from(qEl.querySelectorAll('input[type="checkbox"]'));
    if (checkboxes.length > 0) {
      // The option strings the AI chose. Prefer answerParts; otherwise split the
      // answer on newlines / semicolons and on commas that are NOT inside
      // parentheses (so "Include Explicit, Measurable Outcomes" stays whole
      // enough — and even if a label's own comma splits it, both halves match
      // back to the same box).
      const partList = (usable ? parts.map(p => p.trim())
                               : answer.split(/[\n;]+|,(?![^)]*\))/).map(s => s.trim()))
                       .filter(Boolean);

      // Match EACH chosen string to ONE checkbox. Per-part matching is what fixes
      // the old bugs: it can legitimately select ALL boxes when the answer is
      // "all of the above" (the old code aborted in that case and picked nothing),
      // it survives paraphrased/short labels, and one vague part can only ever
      // pull in one box, never sweep the whole list.
      const chosen = new Set();
      for (const part of partList) {
        const i = matchOptionIndex(checkboxes, part, qEl);
        if (i >= 0) chosen.add(i);
      }

      if (chosen.size > 0) {
        let any = false;
        checkboxes.forEach((cb, i) => { if (chosen.has(i) && !cb.checked) { cb.click(); any = true; } });
        // Success if we ticked something, or the intended boxes were already ticked.
        if (any || [...chosen].every(i => checkboxes[i] && checkboxes[i].checked)) return true;
      }
      // The same positional fallback for checkboxes. This branch returns before
      // the radio passes below, so without it a select-all question whose option
      // text had moved under us (MathJax rendering late) lost every box.
      if (Array.isArray(indexes) && indexes.length) {
        let any = false;
        for (const i of indexes) {
          if (i >= 0 && i < checkboxes.length) {
            if (!checkboxes[i].checked) checkboxes[i].click();
            any = true;
          }
        }
        if (any) return true;
      }
      return false;
    }

    // ── Single answer — radio ─────────────────────────────────────────────────
    const radios  = Array.from(qEl.querySelectorAll('input[type="radio"]'));
    const target    = targets[0]    || answerNorm;
    const targetRaw = rawTargets[0] || answerLower;

    // Pass 0 — INDICATOR-ONLY, and it MUST run first. When the AI answers with
    // just an option reference — "B", "Option B", "B)", "The answer is C", "2",
    // "(3)" — the letter/number is authoritative. Running the fuzzy text passes
    // first was an active bug: a bare "B" fuzzy-matched "Ribosome" (which merely
    // contains the letter b) and picked the wrong option. This resolves the
    // indicator directly, but ONLY when the answer is essentially nothing but the
    // indicator, so a real prose answer can never be hijacked.
    {
      const ref = answerLower
        .replace(/^(the\s+)?(correct\s+)?(answer|choice|option)\s*(is|:)?\s*/i, '')
        .replace(/[.)\]:]+$/, '')
        .trim();
      // A bare "3" is ambiguous: it can POINT AT the third option, or it can BE
      // the answer — "what is the length of the path A→B→C→D" answers 3, and a
      // question about graph nodes answers D. The backend maps the model's
      // letter to the option's TEXT before sending, so by the time it arrives a
      // token that reads exactly like one of the options is the answer itself.
      // Treating it as a position is what made the answer 3 tick the option 2
      // on a four-choice question listed 5 / 4 / 2 / 3.
      const refNorm = normalizeText(ref);
      const isOwnOptionText = !!refNorm && radios.some(input =>
        normalizeText(getOptionLabelText(input, qEl)) === refNorm);
      let idx = -1;
      if (!isOwnOptionText) {
        const lm = ref.match(/^\(?([a-h])\)?$/i);
        if (lm) idx = lm[1].toLowerCase().charCodeAt(0) - 97;
        if (idx < 0) { const nm = ref.match(/^\(?([1-9])\)?$/); if (nm) idx = parseInt(nm[1], 10) - 1; }
      }
      if (idx >= 0 && radios[idx]) { radios[idx].click(); return true; }
    }

    // Pass 1: exact normalized match
    for (const input of radios) {
      const lbl = getOptionLabelText(input, qEl);
      if (normalizeText(lbl) === target) { input.click(); return true; }
    }
    // Pass 2: includes match (normalized). Guarded to targets of 2+ chars — a
    // 1-char target ("b") "includes"-matches any label containing that letter.
    for (const input of radios) {
      const lblNorm = normalizeText(getOptionLabelText(input, qEl));
      if (!lblNorm) continue;
      if ((target.length >= 2 && lblNorm.includes(target)) ||
          (lblNorm.length >= 2 && target.includes(lblNorm))) { input.click(); return true; }
    }
    // Pass 3: raw includes match (same 2-char guard)
    for (const input of radios) {
      const lblLow = getOptionLabelText(input, qEl).toLowerCase();
      if (!lblLow) continue;
      if ((targetRaw.length >= 2 && lblLow.includes(targetRaw)) ||
          (lblLow.length >= 2 && targetRaw.includes(lblLow))) { input.click(); return true; }
    }
    // Pass 4: first 25 chars
    for (const input of radios) {
      const lblNorm = normalizeText(getOptionLabelText(input, qEl));
      if (lblNorm.length < 2) continue;
      if (lblNorm.startsWith(target.slice(0, 25)) || target.startsWith(lblNorm.slice(0, 25))) {
        input.click(); return true;
      }
    }

    // Pass 5: bare-letter fallback (kept for the plain "b" case after text passes)
    //
    // Bounded at 'h', not 'e' and not 'z'. At 'e' a six-option question whose
    // correct answer was F had its letter REJECTED here and nothing was
    // selected at all - the screenshot path returns a letter precisely so it
    // has something to fall back on when its transcribed text does not match
    // the page. Stopping at 'h' covers eight options, more than any real quiz,
    // while staying clear of i / v / x, which are roman-numeral option labels
    // ("I.", "V.") and would be read as indices 8, 21 and 23 if included.
    if (/^[a-h]$/.test(target)) {
      const idx = target.charCodeAt(0) - 97; // 'a'→0, 'b'→1 …
      if (radios[idx]) { radios[idx].click(); return true; }
    }

    // Pass 5b: the same number written another way - only reached when every
    // text pass above has already failed.
    {
      const i = uniqueNumericIndex(radios.map(r => getOptionLabelText(r, qEl)), answer);
      if (i >= 0 && radios[i]) { radios[i].click(); return true; }
    }

    // Pass 6: fallback — single select dropdown
    const selects = qEl.querySelectorAll('select');
    if (selects.length === 1) return autoSelectDropdown(selects[0], answer);

    // Pass 7: positional fallback. Every text pass above has failed, which on a
    // maths question usually means the option text moved under us - Canvas
    // renders MathJax after we read the options, so the label we matched
    // against is not the label we sent. The backend already knows WHICH option
    // the model chose, so use that rather than losing a correct answer.
    // Deliberately last: text is the better signal when it works, and this only
    // runs when nothing else could place the answer at all.
    if (Array.isArray(indexes) && indexes.length) {
      const radios2 = Array.from(qEl.querySelectorAll('input[type="radio"]'));
      const boxes2  = Array.from(qEl.querySelectorAll('input[type="checkbox"]'));
      const inputs2 = radios2.length ? radios2 : boxes2;
      let placed = false;
      for (const i of indexes) {
        if (i >= 0 && i < inputs2.length) {
          if (!inputs2[i].checked) inputs2[i].click();
          placed = true;
          if (radios2.length) break;        // a radio group takes exactly one
        }
      }
      if (placed) return true;
    }

    return false;
  }

  // ── Inject buttons ─────────────────────────────────────────────────────────
  function injectButtons() {
    const questions = findQuestions();

    questions.forEach(qEl => {
      // Must exclude the camera button: it also carries `answerly-btn` (for its
      // size/invisibility CSS), so a bare `.answerly-btn` test made the "?" button
      // impossible to inject whenever screenshot stealth had run first.
      if (qEl.querySelector('.answerly-btn:not(.answerly-cam-btn)')) return;

      const { questionText: rawStem, options, dropdownRows, textInputEls } = extractData(qEl);
      const questionText = stemOrFallback(qEl, rawStem);
      if (!questionText) return;

      // Computed once, here, so every branch below (dropdown / stealth / normal)
      // decides identically — and identically to Solve All. The image test used
      // to live inside the dropdown branch alone, which is why the multiple
      // choice paths silently used a weaker check of their own and would answer
      // "based on the figure above" questions that Solve All declined.
      const needsScreenshot = needsScreenshotFor(qEl, questionText);

      // Free text = no answer options AND no radio/checkbox inputs found in the question
      const hasChoices = !!qEl.querySelector('input[type="checkbox"], input[type="radio"]');
      const isFillInBlank = textInputEls.length > 0 && options.length === 0 && !hasChoices;
      const isFreeText = options.length === 0 && !hasChoices && !isFillInBlank;
      const accent = theme.accentColor || DEFAULT_THEME.accentColor;
      const effectiveAutoSelect = stealthHidden; // quiz stealth: ? button invisible + auto-select
      const showCamBtn          = screenshotStealthActive; // screenshot stealth: camera button

      const header =
        qEl.querySelector('.question_name') ||
        qEl.querySelector('.question-header') ||
        qEl.querySelector('.header') ||
        qEl.firstElementChild;
      if (!header) return;

      // ── Trigger button ────────────────────────────────────────────────────
      const btn = document.createElement('button');
      btn.type      = 'button';
      btn.className = `answerly-btn ${INJECTED}`;
      btn.title     = 'Answerly AI — hint & answer';
      btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;

      // Apply accent color + auto-select invisible mode
      btn.style.setProperty('background', accent, 'important');
      btn.style.setProperty('box-shadow', `0 2px 8px ${accent}88`, 'important');
      if (effectiveAutoSelect) btn.classList.add('answerly-invisible');
      // Stamp the mode this button was BUILT for. Its click behaviour is frozen
      // in a closure at this moment, so a button created while stealth was off
      // keeps normal-mode behaviour forever — even after stealth is switched on.
      // That is the "I can see the button but clicking does nothing" case: a
      // normal-mode button sitting on a page the user is driving as stealth.
      // The reconciler below compares this stamp against the live mode and
      // rebuilds when they diverge.
      btn.dataset.mode = effectiveAutoSelect ? 'stealth' : 'normal';

      header.appendChild(btn);

      // ── Quiz stealth hover tooltip ──────────────────────────────────────────
      // When quiz stealth is on, invisible ? shows "🤫 Auto-Select" on hover
      if (effectiveAutoSelect) {
        btn.addEventListener('mouseenter', () => {
          document.getElementById('answerly-stealth-tip')?.remove();
          const tip = document.createElement('div');
          tip.id          = 'answerly-stealth-tip';
          tip.className   = 'answerly-cam-tooltip';
          tip.textContent = '🤫 Auto-Select';
          document.body.appendChild(tip);
          const r = btn.getBoundingClientRect();
          tip.style.left = r.left + 'px';
          tip.style.top  = (r.top - 26) + 'px';
        });
        btn.addEventListener('mouseleave', () => {
          document.getElementById('answerly-stealth-tip')?.remove();
        });
      }

      if (dropdownRows.length > 0) {
        // ── DROPDOWN QUESTION: solve all dropdowns, show answers in card ──────
        // The card is only ever the SOLVING card now. The screenshot-needed
        // variant it used to carry has moved to the toast, so every path
        // delivers that message the same way, in the same place.
        const card = document.createElement('div');
        card.className     = `answerly-card ${INJECTED}`;
        card.style.display = 'none';
        card.style.setProperty('background',   theme.cardBg,     'important');
        card.style.setProperty('border-color', theme.cardBorder, 'important');
        card.style.setProperty('opacity',      theme.opacity / 100, 'important');
        card.innerHTML =
          `<div class="answerly-badge" style="color:${accent}!important">
               <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
               Answerly AI
             </div>
             <div class="answerly-hint-area">
               <div class="answerly-loading"><div class="answerly-spinner"></div>Solving…</div>
             </div>`;

        const answersEl = qEl.querySelector('.answers') || qEl.querySelector('.answer_group') || qEl.querySelector('table');
        (answersEl || qEl).insertAdjacentElement('afterend', card);

        btn.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (questionNeedsHearing(qEl, questionText)) {
            showScreenshotToast(1, { single: true, audio: true });
            btn.dataset.opened = 'true';
            return;
          }
          if (needsScreenshot) {
            showScreenshotToast(1, { single: true });
            btn.dataset.opened = 'true';
            return;
          }
          if (shouldIgnoreClick(btn, qEl)) return;
          lockBtn(btn);
          btn.dataset.opened = 'true';
          markInflight(qEl);   // stops Solve All duplicating this in-flight request
          if (!effectiveAutoSelect) card.style.display = 'block';

          // Reset area to "Solving…" on every attempt (handles retries cleanly)
          const area = card.querySelector('.answerly-hint-area');
          if (area) area.innerHTML = '<div class="answerly-loading"><div class="answerly-spinner"></div>Solving…</div>';

          const baseQ = questionText.length > 800
            ? questionText.slice(0, 800).trim() + '...'
            : questionText.trim();
          const results = [];

          // Detect matching question: 2+ dropdowns all sharing the same options pool
          const isMatching = dropdownRows.length >= 2 &&
            dropdownRows.every(r =>
              JSON.stringify([...r.options].sort()) === JSON.stringify([...dropdownRows[0].options].sort())
            );

          if (isMatching) {
            // ── Send ALL rows in ONE call so AI can distribute answers correctly ──
            const rows = dropdownRows.map(r => ({
              label: r.rowLabel.replace(/→\s*$/, '').trim(),
              options: r.options,
              selectEl: r.selectEl,
            }));
            let matchingFailed = false;
            await new Promise(resolve => {
              sendSolve(
                { type: 'SOLVE_MATCHING', question: baseQ, rows: rows.map(r => ({ label: r.label, options: r.options })) },
                (resp) => {
                  if (!chrome.runtime.lastError && resp && resp.answers) {
                    // Backend returns numbered keys: {"1": "answer text", "2": "answer text", ...}
                    let filled = 0;
                    const plan = [];
                    rows.forEach((r, i) => {
                      const answer = resp.answers[String(i + 1)];
                      if (!answer) { results.push({ label: r.label, answer: '—', landed: false }); return; }
                      const live = liveSelect(r.selectEl, qEl);
                      const landed = !!live && autoSelectDropdown(live, answer);
                      if (landed) filled++;
                      plan.push({ selectEl: r.selectEl, answer });
                      results.push({ label: r.label, answer, landed });
                    });
                    settleDropdowns(qEl, plan);
                    reportOutcome(resp, filled === rows.length,
                      filled === rows.length ? undefined : `matching: ${filled}/${rows.length} dropdowns set`);
                  } else {
                    matchingFailed = true;
                  }
                  resolve();
                }
              );
            });
            if (matchingFailed) {
              btn.dataset.done = '';
              clearInflight(qEl);
              if (area && !effectiveAutoSelect) area.innerHTML = '<div class="answerly-error">Failed to solve — click to retry.</div>';
              return;
            }
            markSolved(qEl); clearInflight(qEl); unlockBtnSoon(btn);
          } else {
            // ── Non-matching: solve each dropdown separately ──────────────────
            let anySuccess = false;
            const plan = [];
            for (const { rowLabel, selectEl, options: rowOpts } of dropdownRows) {
              const cleanLabel = rowLabel.replace(/→\s*$/, '').trim();
              const q = cleanLabel ? `${baseQ}\n\nFor: "${cleanLabel}"` : baseQ;
              await new Promise(resolve => {
                sendSolve(
                  { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: q, options: rowOpts },
                  (resp) => {
                    if (!chrome.runtime.lastError && resp && !resp.error) {
                      // anySuccess was set from the network call alone, so a
                      // dropdown that selected nothing still counted as solved.
                      const live = liveSelect(selectEl, qEl);
                      const landed = !!live && autoSelectDropdown(live, resp.answer);
                      reportOutcome(resp, landed, landed ? undefined
                        : (live
                            ? `dropdown: no option matched${cleanLabel ? ' for "' + cleanLabel + '"' : ''}`
                            : `dropdown: question re-rendered, blank${cleanLabel ? ' "' + cleanLabel + '"' : ''} not found again`));
                      results.push({ label: cleanLabel, answer: resp.answer, landed });
                      plan.push({ selectEl, answer: resp.answer });
                      if (landed) anySuccess = true;
                    } else {
                      results.push({ label: cleanLabel, answer: '—', landed: false });
                    }
                    resolve();
                  }
                );
              });
              await new Promise(resolve => setTimeout(resolve, 400));
            }
            if (settleDropdowns(qEl, plan)) anySuccess = true;
            if (anySuccess) { markSolved(qEl); unlockBtnSoon(btn); }
            clearInflight(qEl);
            if (!anySuccess) {
              btn.dataset.done = '';
              if (area && !effectiveAutoSelect) area.innerHTML = '<div class="answerly-error">Failed to solve — click to retry.</div>';
              return;
            }
          }

          if (effectiveAutoSelect) { card.style.display = 'none'; return; }
          area.innerHTML = results.map((r, i) =>
            `<div style="padding:5px 0;border-bottom:1px solid #2a2a4a;font-size:12px;">
              <span style="color:#fff!important;font-weight:600;">${i + 1}. ${r.label ? esc(r.label) + ' →' : ''}</span>
              <span style="color:${theme.answerColor}!important;font-weight:700;"> ${esc(r.answer)}</span>
              ${r.landed === false ? '<span style="color:#ff8080!important;font-weight:600;"> (not set — enter this one yourself)</span>' : ''}
            </div>`
          ).join('');
        });

      } else if (effectiveAutoSelect) {
        // ── AUTO-SELECT MODE: invisible button, click silently selects answer ─

        // Image questions used to insert a card into the page here and reveal it
        // on click — a bright panel appearing mid-exam, which is precisely what
        // stealth exists to avoid. The dim toast says the same thing without
        // planting anything in the quiz body.
        //
        // Uses needsScreenshot (image OR a "see the figure above" phrase), the
        // same test as Solve All, so the two can't disagree about this question.
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (questionNeedsHearing(qEl, questionText)) {
            showScreenshotToast(1, { single: true, audio: true });
            btn.dataset.opened = 'true';
            return;
          }
          if (needsScreenshot) {
            showScreenshotToast(1, { single: true });
            btn.dataset.opened = 'true';
            return;
          }
          if (shouldIgnoreClick(btn, qEl)) return;
          lockBtn(btn);
          const liveTextInputs = Array.from(
            qEl.querySelectorAll('input[type="text"], input[type="number"], input:not([type]), textarea')
          ).filter(el => el.type !== 'hidden' && !el.disabled);
          const liveHasChoices = !!qEl.querySelector('input[type="checkbox"], input[type="radio"]');
          if (liveTextInputs.length > 0 && !liveHasChoices) {
            markInflight(qEl);
            sendSolve(
              { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options: [], isMultiSelect: false, blankCount: liveTextInputs.length },
              (resp) => {
                clearInflight(qEl);
                if (!chrome.runtime.lastError && resp && !resp.error) {
                  let filled = autoFillTextInput(liveTextInputs, resp.answer, resp.answerParts, qEl);
                  reportOutcome(resp, filled, filled ? undefined : 'fill-in-blank: no input filled');
                  // Also write into TinyMCE / rich-text iframes directly
                  for (const fr of qEl.querySelectorAll('iframe')) {
                    try {
                      const doc = fr.contentDocument || fr.contentWindow?.document;
                      if (doc?.body?.isContentEditable) {
                        doc.body.focus();
                        if (gradualFillEnabled) {
                          gradualFill(doc.body, resp.answer);
                        } else {
                          doc.body.innerText = resp.answer;
                          ['input', 'change'].forEach(t =>
                            doc.body.dispatchEvent(new Event(t, { bubbles: true }))
                          );
                        }
                        filled = true; break;
                      }
                    } catch { /* cross-origin iframe — skip */ }
                  }
                  if (filled) { btn.dataset.opened = 'true'; markSolved(qEl); unlockBtnSoon(btn); }
                  else btn.dataset.done = '';
                } else {
                  btn.dataset.done = '';
                }
              }
            );
            return;
          }
          if (isFreeText) { btn.dataset.done = ''; return; }
          const isMultiSelect = !!qEl.querySelector('input[type="checkbox"]');
          markInflight(qEl);
          sendSolve(
            { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options, isMultiSelect },
            (resp) => {
              clearInflight(qEl);
              if (!chrome.runtime.lastError && resp && !resp.error) {
                const matched = autoSelectAnswer(qEl, resp.answer, resp.answerParts, resp.answerIndexes);
                reportOutcome(resp, matched, matched ? undefined : selectFailDetail(qEl, options, resp));
                if (matched) {
                  btn.dataset.opened = 'true'; // only mark done after confirmed match
                  markSolved(qEl);
                  unlockBtnSoon(btn);          // a later deliberate click must work
                } else {
                  // Answer came back but didn't match any option — allow retry
                  btn.dataset.done = '';
                }
              } else {
                // Network/server error — allow retry
                btn.dataset.done = '';
                reportSolveOutcome('stealth', resp, chrome.runtime.lastError?.message);
              }
            }
          );
        });

      } else {
        // ── NORMAL MODE: card with hint + answer ───────────────────────────
        const card = document.createElement('div');
        card.className    = `answerly-card ${INJECTED}`;
        card.style.display = 'none';
        card.style.setProperty('background', theme.cardBg, 'important');
        card.style.setProperty('border-color', theme.cardBorder, 'important');
        card.style.setProperty('opacity', theme.opacity / 100, 'important');
        card.innerHTML = `
          <div class="answerly-badge" style="color:${accent}!important">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
            Answerly AI
          </div>
          <div class="answerly-hint-area">
            <div class="answerly-loading"><div class="answerly-spinner"></div>Thinking…</div>
          </div>`;

        const answers = qEl.querySelector('.answers') || qEl.querySelector('.answer_group');
        (answers || qEl).insertAdjacentElement('afterend', card);

        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          // Image question: the toast carries the message now, and the card is
          // never opened — so no empty "Thinking…" panel is left sitting on the
          // page under a question that is never going to be solved.
          if (questionNeedsHearing(qEl, questionText)) {
            showScreenshotToast(1, { single: true, audio: true });
            btn.dataset.opened = 'true';
            return;
          }
          if (needsScreenshot) {
            showScreenshotToast(1, { single: true });
            btn.dataset.opened = 'true';
            return;
          }
          const isOpen = card.style.display !== 'none';
          card.style.display = isOpen ? 'none' : 'block';
          if (!isOpen && !card.dataset.loaded) {
            card.dataset.loaded = 'true';
            const liveTextInputs = Array.from(
              qEl.querySelectorAll('input[type="text"], input[type="number"], input:not([type]), textarea')
            ).filter(el => el.type !== 'hidden' && !el.disabled);
            const liveHasChoices = !!qEl.querySelector('input[type="checkbox"], input[type="radio"]');
            if (liveTextInputs.length > 0 && !liveHasChoices) {
              sendSolve(
                { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options: [], isMultiSelect: false, blankCount: liveTextInputs.length },
                (resp) => {
                  if (chrome.runtime.lastError || !resp) return renderError(card, 'Extension error — try reloading.');
                  if (resp.error) return renderError(card, resp.error, resp.limitReached);
                  renderResult(card, resp.hint, resp.answer, resp.answerParts, []);
                  autoFillTextInput(liveTextInputs, resp.answer, resp.answerParts, qEl);
                  // Also write into TinyMCE / rich-text iframes directly
                  for (const fr of qEl.querySelectorAll('iframe')) {
                    try {
                      const doc = fr.contentDocument || fr.contentWindow?.document;
                      if (doc?.body?.isContentEditable) {
                        doc.body.focus();
                        if (gradualFillEnabled) {
                          gradualFill(doc.body, resp.answer);
                        } else {
                          doc.body.innerText = resp.answer;
                          ['input', 'change'].forEach(t =>
                            doc.body.dispatchEvent(new Event(t, { bubbles: true }))
                          );
                        }
                        break;
                      }
                    } catch { /* cross-origin iframe — skip */ }
                  }
                }
              );
            } else {
              const isMultiSelect = !!qEl.querySelector('input[type="checkbox"]');
              fetchAnswer(card, questionText, options, isMultiSelect, readMarks(qEl));
            }
          }
          if (!isOpen) {
            card.dataset.loaded = 'true';
            btn.dataset.opened  = 'true';
          }
        });
      }

      // ── Camera Button — active whenever screenshot stealth is on ─────────────
      // Quiz stealth on  → button is invisible (hover shows "📸 Screenshot" tip)
      // Quiz stealth off → button is visible (sits left of the ? button)
      // Both work side-by-side; the ? button keeps its normal quiz-solver role.
      // Guard against a second capture trigger: injectButtons() can now run on a
      // question that already has a camera-only button, and two stacked invisible
      // 26px triggers would fire the region-selector overlay on a blind click.
      if (showCamBtn && !qEl.querySelector('.answerly-cam-btn')) {
        const camBtn = document.createElement('button');
        camBtn.type      = 'button';
        // Always invisible — stealth camera button never shows visually
        camBtn.className = `answerly-btn answerly-invisible answerly-cam-btn ${INJECTED}`;
        camBtn.title     = '';
        camBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`;
        header.insertBefore(camBtn, btn);

        camBtn.addEventListener('mouseenter', () => {
          document.getElementById('answerly-stealth-tip')?.remove();
          const tip = document.createElement('div');
          tip.id          = 'answerly-stealth-tip';
          tip.className   = 'answerly-cam-tooltip';
          tip.textContent = '📸 Screenshot';
          document.body.appendChild(tip);
          const r = camBtn.getBoundingClientRect();
          tip.style.left = r.left + 'px';
          tip.style.top  = (r.top - 26) + 'px';
        });
        camBtn.addEventListener('mouseleave', () => {
          document.getElementById('answerly-stealth-tip')?.remove();
        });

        camBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (shouldIgnoreCamClick(camBtn)) return;
          camBtn.dataset.busy = 'true';
          doCameraCapture(camBtn, qEl, questionText);
        });
      }
    });
  }

  // ── API ────────────────────────────────────────────────────────────────────
  function fetchAnswer(card, questionText, options, isMultiSelect, marks) {
    card.dataset.loaded = 'true';
    sendSolve(
      { type: 'SOLVE_QUESTION', marks, question: questionText, options, isMultiSelect: !!isMultiSelect },
      (resp) => {
        if (chrome.runtime.lastError || !resp) {
          return renderError(card, 'Extension error — try reloading.');
        }
        if (resp.error) return renderError(card, resp.error, resp.limitReached);
        renderResult(card, resp.hint, resp.answer, resp.answerParts, options);
      }
    );
  }

  function renderResult(card, hint, answer, answerParts, options) {
    // The backend defends `hint` with `|| ''` but not `answer`, so a reply the
    // model failed to parse arrives as 200 with no error and no answer. That
    // used to reach answer.toLowerCase() below and throw, leaving the card
    // spinning forever — which reads to a student as the extension being
    // broken rather than as one solve that did not land. Say so and let them
    // retry instead.
    if ((answer === undefined || answer === null || answer === '') &&
        !(Array.isArray(answerParts) && answerParts.length)) {
      return renderError(card, 'No answer came back — try again.');
    }
    answer = answer == null ? '' : String(answer);
    const accent = theme.accentColor || DEFAULT_THEME.accentColor;
    const area = card.querySelector('.answerly-hint-area');
    area.innerHTML = `
      <div class="answerly-hint-row" style="color:${theme.hintColor}!important">
        <span class="answerly-hint-lbl" style="color:${theme.hintColor}!important">Hint: </span>${esc(hint)}
      </div>
      <button type="button" class="answerly-reveal" data-open="false" style="color:${theme.buttonColor || DEFAULT_THEME.buttonColor}!important;border-color:${theme.buttonColor || DEFAULT_THEME.buttonColor}!important">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
        Show Answer
      </button>`;

    area.querySelector('.answerly-reveal').addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const open = this.dataset.open === 'true';
      const existing = area.querySelector('.answerly-answer-row');
      if (open) {
        existing?.remove();
        this.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg> Show Answer`;
        this.dataset.open = 'false';
      } else {
        const row = document.createElement('div');
        row.className = 'answerly-answer-row';
        row.style.setProperty('border-color', theme.cardBorder, 'important');
        // The stylesheet hardcodes a dark box, which cannot blend into a light
        // LMS page however the rest of the card is themed.
        row.style.setProperty('background', answerBgFor(theme), 'important');

        // Build the parts array — prefer server's clean answerParts array,
        // then fall back to matching the answer string against the known options list
        // (avoids any comma-splitting that would break options containing commas).
        let parts;
        if (Array.isArray(answerParts) && answerParts.length > 0) {
          parts = answerParts;
        } else if (Array.isArray(options) && options.length > 0) {
          const ansLow = answer.toLowerCase();
          parts = options.filter(opt => ansLow.includes(opt.trim().toLowerCase()));
          if (parts.length === 0) parts = [answer];
        } else {
          parts = [answer];
        }

        let answerBodyHtml;
        if (parts.length > 1) {
          // Multiple answers: each on its own bolded line with a divider
          answerBodyHtml = parts.map((p, i) => `
            <div style="
              display:flex; align-items:flex-start; gap:8px;
              padding:6px 0;
              ${i < parts.length - 1 ? 'border-bottom:1px solid #2a2a4a;' : ''}
            ">
              <span style="color:${accent};font-weight:900;flex-shrink:0;margin-top:1px;">✓</span>
              <span style="color:${theme.answerColor};font-weight:${theme.answerWeight || DEFAULT_THEME.answerWeight};font-size:14px;line-height:1.4;">${esc(p)}</span>
            </div>`).join('');
        } else {
          // Single answer: bold, large
          answerBodyHtml = `<div class="answerly-answer-text" style="color:${theme.answerColor}!important;font-weight:${theme.answerWeight || DEFAULT_THEME.answerWeight}!important;">${esc(parts[0] || answer)}</div>`;
        }

        row.innerHTML = `<span class="answerly-answer-lbl" style="color:${accent}!important">Answer</span>${answerBodyHtml}`;
        this.insertAdjacentElement('afterend', row);
        this.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="transform:rotate(90deg)"><polyline points="9 18 15 12 9 6"/></svg> Hide Answer`;
        this.dataset.open = 'true';
      }
    });
  }

  function renderError(card, msg, limitReached) {
    const limitHtml = limitReached
      ? `<div class="answerly-error" style="margin-top:6px!important;">Daily limit reached — resets at midnight UTC.</div>`
      : '';
    card.querySelector('.answerly-hint-area').innerHTML =
      `<div class="answerly-error">${esc(msg)}</div>${limitHtml}`;
  }

  function esc(s) {
    return String(s)
      .replace(/&/g,'&amp;')
      .replace(/</g,'&lt;')
      .replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;');
  }

  // ── Solve All — entry point, queueing + re-entrancy ─────────────────────────
  // Previously SOLVE_ALL was silently DROPPED if it arrived before the async
  // bootstrap set solverActive — the "sometimes it works, sometimes it doesn't".
  // Now an early message is queued and drained once state is known.
  let solveAllRunning = false;

  function handleSolveAll() {
    if (!stateReady) {          // race with bootstrap — queue, never drop
      pendingSolveAll = Date.now();
      syncState();
      return;
    }
    if (!solverActive) return;  // genuinely off — do nothing
    runSolveAll();
  }

  function drainPendingSolveAll() {
    if (!pendingSolveAll) return;
    const age = Date.now() - pendingSolveAll;
    pendingSolveAll = 0;        // clear BEFORE running so it can never double-fire
    if (age > 15000) return;    // stale — the user has navigated on
    if (solverActive) runSolveAll();
  }

  function runSolveAll() {
    if (solveAllRunning) return; // repeated clicks never stack passes (= never double-bill)
    solveAllRunning = true;
    injectStyles();
    injectButtons();
    // solveAllDirect staggers requests ~1200ms apart; a flat 8s retry used to
    // fire BEFORE the first pass finished dispatching on quizzes with 7+
    // questions, double-billing every one of them. Scale the retry to the pass.
    const { delay: firstPassDuration, skippedImages, skippedAudio } = solveAllDirect();
    // Only the first pass reports skips. The retry re-walks the same questions
    // and would skip them again, popping a second toast ~8s later.
    if (skippedImages > 0) {
      showScreenshotToast(skippedImages);   // records once, then draws in normal mode
    }
    // Audio is reported separately and NOT recorded as a skipped image: the
    // popup's "use the screenshot tool" nudge is wrong advice for a question
    // nothing we have can answer.
    if (skippedAudio > 0) showScreenshotToast(skippedAudio, { audio: true });
    const retryIn = Math.max((firstPassDuration || 0) + 6000, 8000);
    setTimeout(solveAllDirect, retryIn);
    setTimeout(() => { solveAllRunning = false; }, retryIn + 5000);
  }

  // ── Image-dependent question detection ──────────────────────────────────────
  // A question whose answer lives in a picture cannot be solved from its text.
  // Sending it anyway doesn't fail loudly — the model just picks one of the
  // options at random, which looks like a normal answer and is right ~25% of the
  // time. That silent guessing is what produced a 50% midterm.
  //
  // Both the "?" button and Solve All must agree on what counts as
  // image-dependent, so the test lives here once. It previously existed only
  // inside injectButtons(), which is why Solve All guessed on questions the
  // "?" button refused.
  const NEEDS_SCREENSHOT_RE = /refer to|see (the |figure|diagram|image|graph|chart|table|packet|trace|capture|exhibit)|based on (the |figure|diagram|image|above)|shown (in|below|above)|in the (figure|diagram|image|graph|chart|table|packet|capture)/i;

  // An icon, a bullet or a spacer is not a picture the question depends on.
  // questionHasImage() treated any <img> as reason to send the student to the
  // camera, which is a second way an ordinary multiple-choice question could
  // be told it needed a screenshot.
  //
  // Only images KNOWN to be small are skipped. Canvas adds loading="lazy", so
  // anything below the fold reports naturalWidth 0 until it scrolls in - an
  // unknown size must count as a real picture or every lazy image would be
  // ignored.
  function imageIsDecorative(img) {
    try {
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (!w && !h) return false;            // size unknown: assume it matters
      return w > 0 && h > 0 && w <= 24 && h <= 24;
    } catch { return false; }
  }

  function questionHasImage(qEl) {
    // Only inside the question text — ignore decorative icons in headers/labels.
    const qTextEl = qEl.querySelector('.question_text, [data-question-text], .question-text, .formattedHtml');
    if (!qTextEl) return false;
    // An EQUATION image does not count. Its content is recoverable as LaTeX by
    // extractData, so the model can read it perfectly well — treating it as an
    // unreadable picture would skip every maths question on the quiz and hand
    // the student a blank paper instead of an answer.
    return [...qTextEl.querySelectorAll('img')].some(img => {
      const src = img.getAttribute('src');
      if (src === '') return false;
      if (imageIsDecorative(img)) return false;
      // An equation image only counts as READABLE if its LaTeX actually came
      // back. A maths image with no title/alt/data-equation-content is just as
      // opaque as a photograph, and must route to the screenshot tool rather
      // than be dropped on the floor as "handled".
      if (isEquationImage(img)) return !equationLatex(img);
      return true;
    });
  }

  // An answer CHOICE whose label is a picture extracts as the empty string, so
  // extractData() drops it (the `if (t && …)` guard) and the model is asked to
  // pick from a list missing the very options the question is about. It answers
  // from the stem alone — the same silent guessing questionHasImage() exists to
  // stop, and what a student hit on an image-choice multiple-choice section.
  //
  // Only a choice with NO text counts. One carrying both a picture and a label
  // still gives the model something real to match on, and flagging those would
  // push every illustrated quiz to the camera for no reason.
  const CHOICE_HOST_SEL = '.answer, .answer-option, .answer_choice, [data-answer], li, tr';

  function choiceImageUnreadable(hostEl) {
    const imgs = [...hostEl.querySelectorAll('img')]
      .filter(img => img.getAttribute('src') !== '');
    if (!imgs.length) return false;
    // Readable only if EVERY image is an equation whose LaTeX actually came back.
    return !imgs.every(img => isEquationImage(img) && equationLatex(img));
  }

  // The container holding THIS choice and nothing else. A host with more than
  // one input is the answer list, not one option, so an image inside it could
  // belong to any of them - and `|| qEl`, which this used to fall back to, is
  // the whole question, stem included. Either way a picture somewhere else in
  // the question made a plain text choice look like an unreadable one.
  //
  // nqChoiceHost() in newQuizSolver.js has had this guard since it shipped;
  // this brings Classic in line with it.
  function choiceHost(input) {
    for (const el of [input.closest('label'), input.closest(CHOICE_HOST_SEL), input.parentElement]) {
      if (!el) continue;
      if (el.querySelectorAll('input[type="radio"], input[type="checkbox"]').length > 1) continue;
      return el;
    }
    return null;   // cannot tell which part is this choice - say nothing
  }

  function choicesHaveUnreadableImage(qEl) {
    try {
      const inputs = [...qEl.querySelectorAll('input[type="radio"], input[type="checkbox"]')];
      if (inputs.length) {
        return inputs.some(input => {
          if ((getOptionLabelText(input, qEl) || '').trim()) return false;
          const host = choiceHost(input);
          return host ? choiceImageUnreadable(host) : false;
        });
      }
      // No real inputs — mirror extractData()'s rendered-choice fallback.
      return [...qEl.querySelectorAll(
        '.answer .answer_label, .answer_label, [data-answer-text], ' +
        '.answer .answer_text, .answer_text, .answer label'
      )].some(el => !(el.innerText || '').trim() && choiceImageUnreadable(el));
    } catch { return false; }   // never let detection break solving
  }

  // Every MathML tag linearizeMath() can actually write out, plus the wrappers
  // that carry no meaning of their own. Anything inside a <math> that is NOT
  // in here falls through linearizeMath()'s default branch, which joins the
  // children with spaces - and that silently destroys the notation.
  //
  // Measured by running textWithMath() over every construct (fixture
  // mathml.html, 23 cases). What this set covers comes out right:
  //     mfrac   -> (3)/(4)          msqrt  -> sqrt(16)
  //     msup    -> 2^(10)           mroot  -> root3(x)
  //     msub    -> x_(1)            nested -> (x^(2))/(sqrt(y))
  // What it does not, comes out unusable:
  //     mtable  2x2 matrix          -> "1 2 3 4"
  //     mfenced 3x3 determinant     -> "1 0 2 3 1 4 5 6 0"
  //     msubsup x sub 1 sup 2       -> "x 1 2"
  //     mover   overbar / vector    -> "x ̅" / "v →"
  //     munderover  sum with limits -> "∑ n = 1 5 n"
  // A matrix answered off "1 2 3 4" is a confident wrong answer, which is
  // worse than sending the student to the camera. A LIST of bad tags was the
  // wrong shape for this: it has to be kept in step with the linearizer by
  // hand, and the first version of it both over-reached (flagging sup, which
  // reads fine) and under-reached (missing mtable entirely). Teach
  // linearizeMath a new tag and add it here; until then it routes to the tool
  // that can read it.
  const MATH_LINEARIZED = new Set([
    'math', 'semantics', 'annotation', 'annotation-xml',
    'mrow', 'mi', 'mn', 'mo', 'mtext', 'mspace',
    'mstyle', 'mpadded', 'mphantom',
    'mfrac', 'msup', 'msub', 'msqrt', 'mroot',
  ]);

  // A fraction drawn with CSS boxes instead of markup flattens to "39" for
  // three-ninths, and there is no structure to read it back from.
  const LOSSY_MATH_SEL = '.frac, .fraction';

  function mathHasUnhandledMarkup(textEl) {
    try {
      return [...textEl.querySelectorAll('math *')]
        .some(n => !MATH_LINEARIZED.has((n.tagName || '').toLowerCase()));
    } catch { return false; }
  }

  /**
   * True when this question is maths whose notation did NOT survive extraction.
   *
   * equationTexts() recovers LaTeX from Canvas equation images and from MathJax
   * annotation nodes, and when it does the model sees the real expression. But a
   * quiz written with bare MathML, or with unicode italics and <sup> tags, gives
   * it nothing to recover: innerText renders 6/(x^3+x^2-2x) as "6 x 3 + x 2 - 2 x".
   * The fraction and the exponents are simply gone.
   *
   * That is not a hard question, it is an ambiguous one, and the model answers it
   * by guessing which reading was intended — how a partial-fractions quiz came
   * back 0/2 with confident, well-formed, wrong answers. Refusing sends the
   * student to the screenshot tool, which reads the rendered equation instead.
   */
  // A fraction drawn with CSS boxes decides on its own, like unhandled MathML:
  // it flattens to "39" for three-ninths and there is no structure to read it
  // back from, whatever else the question contains. It used to need a maths
  // symbol elsewhere in the text to corroborate it, which a bare "Simplify
  // 3/9" does not have - so it was never flagged at all.
  //
  // Checked rather than trusted, because `.frac` is a class name and could in
  // principle belong to something else: the element has to be short and
  // contain a digit, which a real fraction always is and prose is not.
  function looksLikeCssFraction(el) {
    try {
      const node = el.querySelector('.frac, .fraction');
      if (!node) return false;
      const t = String(node.textContent || '').replace(/\s+/g, '');
      return t.length > 0 && t.length <= 20 && /\d/.test(t);
    } catch { return false; }
  }

  function mathIsLossy(qEl) {
    try {
      const textEl = qEl.querySelector('.question_text, [data-question-text], .question-text') || qEl;
      // LaTeX was recovered, so the model sees the true expression. Answer it.
      if (equationTexts(textEl).length) return false;
      // Markup the linearizer cannot write out settles it by itself. An
      // <mtable>, <mover>, <msubsup> or <mfenced> appears only in maths, and
      // once flattened the notation is gone whatever subject it came from -
      // a truth table, a determinant and a vector all read as bare numbers.
      // Gating this behind a symbol test is what let 17 of 19 subjects
      // through: a logic question with a truth table carries no arithmetic
      // symbol at all.
      if (mathHasUnhandledMarkup(textEl)) return true;
      if (looksLikeCssFraction(textEl)) return true;
      // Nothing structural left to lose. A question whose only sign of maths is
      // a symbol or a styled unicode letter reads back from the text intact,
      // so there is nothing a camera would add - and deciding otherwise is
      // what sent ordinary multiple-choice questions to it.
      return false;
    } catch { return false; }   // never let detection break solving
  }

  // A question you have to LISTEN to. The model cannot hear, and the screenshot
  // tool cannot help either, so this is the one case where the honest move is to
  // decline rather than route the student somewhere.
  //
  // Measured over real graded attempts: questions of this shape scored 50.0%
  // across 22 of them — exactly chance on a binary choice — because the model
  // guesses confidently instead of saying it cannot tell. A wrong answer the
  // student trusts is worse than no answer, and it spends one of their 150
  // daily solves to produce it.
  //
  // Deliberately narrow. It matches INSTRUCTIONS to listen, not the topic of
  // sound: "click the play button" is an audio question, "which frequency range
  // is audible to humans" is a perfectly answerable text one. An actual <audio>
  // element is the only non-phrase signal trusted here.
  const NEEDS_HEARING_RE = /\b(?:click|press|hit|select)\s+(?:on\s+)?(?:the\s+)?play\b|\bplay button\b|\blisten (?:to the|again)\b|\bwhat you (?:hear|heard)\b|\byou (?:will )?hear\b/i;

  function questionNeedsHearing(qEl, questionText) {
    try {
      if (qEl && qEl.querySelector('audio, [class*="audio-player"], [data-testid*="audio"]')) return true;
    } catch (e) { /* detached node */ }
    return NEEDS_HEARING_RE.test(questionText || '');
  }

  // A phrase like "see the table below" is only evidence that something cannot
  // be read when there IS something unreadable. A question whose "table" is a
  // real HTML <table>, or whose "passage" is a block of text, is already fully
  // available to the model, and refusing it hands the student a blank page.
  // Measured on fixture gate-test.html: three such shapes - a readable table,
  // an ordered list and a quoted passage - were refused on 1.3.62 despite
  // every word being present as text.
  //
  // Direction is what makes this safe to check. A phrase pointing BACK
  // ("refer to the figure above") may be naming a shared stimulus that lives
  // OUTSIDE this question element, which cannot be inspected from here, so
  // those stay an independent trigger exactly as before. Only a phrase that
  // points FORWARD, at content inside the question, is checked against what is
  // actually there - and it still refuses the moment real media is present.
  const REFERS_FORWARD_RE = /\b(?:below|following|that follows|beneath|underneath)\b/i;

  // Media that would make a forward-pointing phrase genuine. A decorative icon
  // does not count, or a table question with a course logo beside it would be
  // refused for the logo. <math> is deliberately absent: mathIsLossy() judges
  // maths properly on its own, and counting it here would refuse every
  // linearisable fraction that happened to say "shown below".
  function stemHasMedia(qEl) {
    try {
      const t = qEl.querySelector('.question_text, [data-question-text], .question-text') || qEl;
      if (t.querySelector('svg, canvas, video, audio, object, embed, picture, iframe')) return true;
      return [...t.querySelectorAll('img')].some(
        img => img.getAttribute('src') !== '' && !imageIsDecorative(img));
    } catch { return true; }   // cannot tell - stay conservative
  }

  function phraseNeedsScreenshot(qEl, questionText) {
    const text = questionText || '';
    if (!NEEDS_SCREENSHOT_RE.test(text)) return false;
    if (!REFERS_FORWARD_RE.test(text)) return true;   // referent may be elsewhere
    return stemHasMedia(qEl);
  }

  function needsScreenshotFor(qEl, questionText) {
    return questionHasImage(qEl)
        || choicesHaveUnreadableImage(qEl)
        || phraseNeedsScreenshot(qEl, questionText)
        || mathIsLossy(qEl);
  }

  // A question whose stem is pure picture — a labelled diagram with the
  // dropdowns sitting beside it — extracts as the empty string, because there
  // is no text in it to extract. Every injection path used to `return` on that
  // emptiness, so the question got no "?" button, no camera button, and the
  // screenshot keybind found nothing under the cursor to click. The one
  // question on the quiz that most needed the screenshot tool was the only one
  // that could not reach it, and it failed silently in both modes.
  //
  // Standing a placeholder in keeps the question in play. It still reads as a
  // screenshot question either way, because NEEDS_SCREENSHOT_RE matches the
  // placeholder itself — so the "?" button points at the camera and Solve All
  // counts it as skipped rather than passing over it without a word.
  const IMAGE_ONLY_STEM = 'See the image for this question.';

  // Deliberately broad. The question being asked is "is this a real question",
  // never "which type is it" — an enumerated list of control types is how this
  // bug happened once already, and a list that forgets input[type=number] or an
  // essay's editor iframe would simply reproduce it on a different question.
  // So: every input except the kinds that are not answers, plus the ARIA shapes
  // New Quizzes builds its widgets from, plus drag handles and editor frames.
  const ANSWERABLE_SEL = [
    'select', 'textarea', '[contenteditable="true"]',
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"])',
    '[role="combobox"]', '[role="listbox"]', '[role="radio"]',
    '[role="checkbox"]', '[role="textbox"]',
    '[draggable="true"]', 'iframe'
  ].join(', ');

  // Media that can carry the whole question when there is no text beside it:
  // a hot-spot image, a plotted graph, an embedded clip.
  const STEM_MEDIA_SEL = 'img, svg, canvas, video, audio, object, embed, picture, math, iframe';

  function stemOrFallback(qEl, questionText) {
    if (questionText && questionText.trim()) return questionText;
    try {
      // A "text (no question)" block is a shared passage the other questions
      // refer back to, not something to answer. It already feeds quiz context.
      if (qEl.classList && qEl.classList.contains('text_only_question')) return '';
      const stem = qEl.querySelector('.question_text, [data-question-text], .question-text') || qEl;
      if (stem.querySelector(STEM_MEDIA_SEL)) return IMAGE_ONLY_STEM;
      return qEl.querySelector(ANSWERABLE_SEL) ? IMAGE_ONLY_STEM : '';
    } catch { return ''; }
  }

  // ── What this question is worth ─────────────────────────────────────────────
  // Canvas renders the mark value in the question HEADER, never inside
  // .question_text, so the stem we send carries no hint of it and every
  // open-ended answer came back the same length whatever the question was worth.
  // Measured on a real Classic quiz: .question_points holds the bare number
  // ("2"), .question_points_holder the label ("2 pts").
  //
  // A graded review page shows "3 / 5" in that same element, so the LAST number
  // is taken - the mark the question is worth, not the mark earned.
  //
  // Returns null rather than a guess whenever it is not certain: zero (surveys),
  // absurd values, and a missing element all fall back to the backend's
  // wording-based rules, which is exactly the behaviour that shipped before.
  function readMarks(qEl) {
    try {
      if (!qEl) return null;
      const sane = v => (Number.isFinite(v) && v > 0 && v <= 200) ? v : null;
      const bare = qEl.querySelector('.question_points');
      if (bare) {
        const nums = bare.innerText.replace(/,/g, '').match(/\d+(?:\.\d+)?/g);
        if (nums && nums.length) {
          const v = sane(parseFloat(nums[nums.length - 1]));
          if (v) return v;
        }
      }
      const holder = qEl.querySelector('.question_points_holder, [class*="points"]');
      if (holder) {
        const m = holder.innerText.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(?:pts?|points?)\b/i);
        if (m) return sane(parseFloat(m[1]));
      }
      return null;
    } catch { return null; }
  }

  // ── "Use the screenshot tool" toast ─────────────────────────────────────────
  // Solve All now skips image questions instead of guessing. Skipping silently
  // would leave them blank with no explanation, so say so. Auto-dismisses after
  // 5s; the X closes it immediately.
  //
  // Deliberately NOT shown in quiz stealth mode — a banner appearing on screen
  // would defeat the entire point of stealth.
  // The toast is transient — 5 seconds, or gone the moment the X is clicked.
  // This record is what survives it, so a student who looked away, or who wants
  // to check afterwards which questions were left blank, can still find out
  // from the popup.
  function recordSkippedImages(count, reason) {
    try {
      chrome.storage.local.set({ answerlySkippedImages: {
        ts: Date.now(), count, reason: reason || 'image',
      }});
      // Also report it. This count used to live only in the student's own
      // browser, so the number of questions Answerly declined was invisible to
      // us - the first time a customer asked, there was nothing to look up.
      chrome.runtime.sendMessage(
        { type: 'REPORT_SKIPPED', count, reason: reason || 'image',
          quizTitle: getQuizTitle() },
        () => void chrome.runtime.lastError
      );
    } catch { /* context invalidated */ }
  }

  // Two looks, one component:
  //   normal  — full brightness, reads like any other notification
  //   stealth — dimmed and muted: no accent border, no drop shadow, lower
  //             contrast. Legible to the person using it, but it does not
  //             catch the eye of someone glancing at the screen.
  // Auto-dismisses after 5s in both; the X closes it immediately.
  function showScreenshotToast(count, opts = {}) {
    // In stealth puts nothing on screen. A panel appearing mid-quiz is the one
    // thing stealth exists to prevent, and a dimmed panel is still a panel -
    // the comment above recordSkippedImages has always said this, but the code
    // drew a muted toast anyway. The message is not lost: it is recorded for
    // the popup, so the student reads it in the extension menu instead.
    // ONE recorder for the whole feature. The callers below used to record as
    // well, so every stealth skip was counted TWICE - 133 of 140 rows in a live
    // 3-hour window were duplicates - while an AUDIO skip in normal mode was
    // recorded nowhere at all. The same bug, in opposite directions.
    recordSkippedImages(count, opts.audio ? 'audio' : 'image');
    if (stealthHidden) return;
    // Normal mode is deliberately quiet too - this is information, not an
    // alert, and it should not pull the eye off the question being answered.
    const dim = opts.dim !== undefined ? opts.dim : true;
    document.getElementById('answerly-shot-toast')?.remove();

    const accent = theme.accentColor || DEFAULT_THEME.accentColor;
    const box = document.createElement('div');
    box.id = 'answerly-shot-toast';
    box.className = INJECTED;
    const css = {
      position: 'fixed', top: '20px', right: '20px', zIndex: '2147483647',
      display: 'flex', alignItems: 'flex-start', gap: '10px',
      maxWidth: dim ? '290px' : '330px',
      padding: dim ? '10px 12px' : '13px 14px',
      // A coloured edge and a drop shadow are what make a panel catch
      // peripheral vision, so the dim variant drops both entirely.
      background: dim ? 'rgba(28,32,42,.82)' : '#1f2430',
      color: dim ? '#9aa3b2' : '#f2f4f8',
      border: dim ? '1px solid rgba(255,255,255,.10)' : '1px solid ' + accent,
      borderLeft: dim ? '1px solid rgba(255,255,255,.10)' : '4px solid ' + accent,
      borderRadius: '8px',
      boxShadow: dim ? 'none' : '0 6px 22px rgba(0,0,0,.35)',
      opacity: dim ? '.72' : '1',
      font: (dim ? '12px' : '13px') + '/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
    };
    for (const k in css) box.style.setProperty(
      k.replace(/[A-Z]/g, m => '-' + m.toLowerCase()), css[k], 'important');

    const msg = document.createElement('div');
    msg.style.setProperty('flex', '1', 'important');
    // `single` = the "?" button declined one specific question the student just
    // clicked; the plural wording is for a Solve All pass over the whole page.
    // Wording stays true for both reasons a question gets routed here: its answer
    // lives in a picture, or it is maths whose fractions and exponents did not
    // survive being read as text. Saying "uses an image" would be wrong for the
    // second, and a student who sees a plainly-visible equation described as an
    // image reasonably concludes the extension is broken.
    // The audio wording is a different message, not a variant of the same one:
    // there is no tool to point at. Saying "use the screenshot tool" on a
    // listening question would send the student in a circle.
    const body = opts.audio
      ? (opts.single
          ? 'Answerly cannot hear audio, so this one is yours to answer. Guessing it would be a coin flip.'
          : (count === 1 ? '1 question' : count + ' questions') +
            ' need you to listen to audio. Answerly cannot hear, so ' +
            (count === 1 ? 'it was' : 'they were') + ' skipped rather than guessed.')
      : opts.single
      ? 'This question needs the screenshot tool — the text alone does not capture it, so it was skipped.'
      : (count === 1
          ? '1 question needs the screenshot tool, so it was skipped.'
          : count + ' questions need the screenshot tool, so they were skipped.') +
        ' Use it on ' + (count === 1 ? 'it' : 'them') + ' — ' +
        'answering from the text alone would just be a guess.';
    msg.innerHTML =
      '<div style="font-weight:' + (dim ? '600' : '700') + ';margin-bottom:3px">' +
      (opts.audio ? '🔇 Audio question' : '📸 Screenshot needed') + '</div>' + body;

    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.setAttribute('aria-label', 'Dismiss');
    const restOpacity = dim ? '.5' : '.65';
    const xcss = {
      flex: 'none', width: '22px', height: '22px', padding: '0',
      marginTop: '-2px', cursor: 'pointer', background: 'transparent',
      border: 'none', color: dim ? '#9aa3b2' : '#f2f4f8',
      fontSize: '19px', lineHeight: '20px',
      opacity: restOpacity, borderRadius: '4px',
    };
    for (const k in xcss) x.style.setProperty(
      k.replace(/[A-Z]/g, m => '-' + m.toLowerCase()), xcss[k], 'important');
    x.addEventListener('mouseenter', () => x.style.setProperty('opacity', '1', 'important'));
    x.addEventListener('mouseleave', () => x.style.setProperty('opacity', restOpacity, 'important'));

    // Close immediately on X, and cancel the pending auto-dismiss so a later
    // timer can't remove a toast the user has already replaced.
    let timer = null;
    const close = () => { clearTimeout(timer); box.remove(); };
    x.addEventListener('click', close);

    box.appendChild(msg);
    box.appendChild(x);
    document.body.appendChild(box);
    timer = setTimeout(close, 4500);
  }

  // ── Solve All — direct API path (works in both normal + stealth mode) ────────
  // Bypasses button-click so normal-mode cards never appear and usage is never
  // burned on free-text/essay questions that can't be auto-filled.
  //
  // Returns { delay, skippedImages } — runSolveAll uses delay to scale its retry
  // and skippedImages to decide whether to surface the screenshot toast.
  function solveAllDirect() {
    let delay = 0;
    let skippedImages = 0;
    let skippedAudio  = 0;
    findQuestions().forEach(qEl => {
      const btn = qEl.querySelector(`.answerly-btn.${INJECTED}:not(.answerly-cam-btn)`);
      // Skip if genuinely answered, or if a request for it is still in flight.
      // Tracked per question element (not on the button's dataset) so it survives
      // a re-render and can't be set by merely VIEWING a card.
      if (solvedQ.has(qEl) || isBusy(qEl)) return;

      const { questionText: rawStem, options, dropdownRows, textInputEls } = extractData(qEl);
      const questionText = stemOrFallback(qEl, rawStem);
      if (!questionText) return;

      const hasChoices    = !!qEl.querySelector('input[type="checkbox"], input[type="radio"]');
      const hasDropdown   = dropdownRows.length > 0;
      const isFillInBlank = textInputEls.length > 0 && !hasChoices && !hasDropdown;
      // Skip free-text essay questions — can't auto-select, don't burn usage
      if (!hasChoices && !hasDropdown && !isFillInBlank) return;
      // Skip already-filled text inputs
      if (isFillInBlank && textInputEls[0].value?.trim()) return;
      // Skip image-dependent questions. The "?" button already refuses these and
      // points at the screenshot tool; Solve All used to send them anyway with
      // the image stripped out, so the model answered from the text alone and
      // guessed. Counted so the caller can explain the blanks.
      if (questionNeedsHearing(qEl, questionText)) { skippedAudio++; return; }
      if (needsScreenshotFor(qEl, questionText)) { skippedImages++; return; }

      setTimeout(() => {
        if (hasDropdown) {
          const isMatching = dropdownRows.length >= 2 &&
            dropdownRows.every(r => JSON.stringify([...r.options].sort()) ===
                                     JSON.stringify([...dropdownRows[0].options].sort()));
          if (isMatching) {
            const rows = dropdownRows.map(r => ({
              label:    r.rowLabel.replace(/→\s*$/, '').trim(),
              options:  r.options,
              selectEl: r.selectEl,
            }));
            markInflight(qEl);
            sendSolve(
              { type: 'SOLVE_MATCHING', question: questionText,
                rows: rows.map(r => ({ label: r.label, options: r.options })) },
              (resp) => {
                clearInflight(qEl);
                if (chrome.runtime.lastError || !resp || !resp.answers) {
                  reportSolveOutcome('matching', resp, chrome.runtime.lastError?.message);
                  return;
                }
                let anyFilled = false;
                let filled = 0;
                const plan = [];
                rows.forEach((r, i) => {
                  const ans = resp.answers[String(i + 1)];
                  const live = ans ? liveSelect(r.selectEl, qEl) : null;
                  if (live && autoSelectDropdown(live, ans)) { anyFilled = true; filled++; }
                  if (ans) plan.push({ selectEl: r.selectEl, answer: ans });
                });
                if (settleDropdowns(qEl, plan)) anyFilled = true;
                // Reported even on success: without this, dropdown questions
                // never entered the selection stats at all, so a silent fill
                // failure could not show up as one.
                reportOutcome(resp, filled === rows.length,
                  filled === rows.length ? undefined : `matching: ${filled}/${rows.length} dropdowns set`);
                if (anyFilled) { markSolved(qEl); if (btn) btn.dataset.opened = 'true'; }
              }
            );
          } else {
            // Independent dropdowns — solve each row separately
            markInflight(qEl);
            let rowsLeft = dropdownRows.length;
            dropdownRows.forEach(({ rowLabel, selectEl, options: rowOpts }, i) => {
              setTimeout(() => {
                const cleanLabel = rowLabel.replace(/→\s*$/, '').trim();
                const q = cleanLabel ? `${questionText}\n\nFor: "${cleanLabel}"` : questionText;
                sendSolve(
                  { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: q, options: rowOpts },
                  (resp) => {
                    if (--rowsLeft <= 0) clearInflight(qEl);
                    if (!chrome.runtime.lastError && resp && !resp.error) {
                      const live = liveSelect(selectEl, qEl);
                      const landed = !!live && autoSelectDropdown(live, resp.answer);
                      reportOutcome(resp, landed, landed ? undefined
                        : (live
                            ? `dropdown: no option matched${cleanLabel ? ' for "' + cleanLabel + '"' : ''}`
                            : `dropdown: question re-rendered, blank${cleanLabel ? ' "' + cleanLabel + '"' : ''} not found again`));
                      if (landed) {
                        markSolved(qEl); if (btn) btn.dataset.opened = 'true';
                      }
                    } else {
                      reportSolveOutcome('dropdown', resp, chrome.runtime.lastError?.message);
                    }
                  }
                );
              }, i * 600);
            });
          }
        } else if (isFillInBlank) {
          markInflight(qEl);
          sendSolve(
            { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options: [], isMultiSelect: false, blankCount: textInputEls.length },
            (resp) => {
              clearInflight(qEl);
              if (!chrome.runtime.lastError && resp && !resp.error) {
                const filled = autoFillTextInput(textInputEls, resp.answer, resp.answerParts, qEl);
                reportOutcome(resp, filled, filled ? undefined : 'solve-all: no input filled');
                if (filled) {
                  markSolved(qEl); if (btn) btn.dataset.opened = 'true';
                }
              } else {
                reportSolveOutcome('fill-blank', resp, chrome.runtime.lastError?.message);
              }
            }
          );
        } else {
          const isMultiSelect = !!qEl.querySelector('input[type="checkbox"]');
          markInflight(qEl);
          sendSolve(
            { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options, isMultiSelect },
            (resp) => {
              clearInflight(qEl);
              if (!chrome.runtime.lastError && resp && !resp.error) {
                const matched = autoSelectAnswer(qEl, resp.answer, resp.answerParts, resp.answerIndexes);
                reportOutcome(resp, matched, matched ? undefined : 'solve-all: ' + selectFailDetail(qEl, options, resp));
                if (matched) {
                  markSolved(qEl); if (btn) btn.dataset.opened = 'true';
                }
              } else {
                reportSolveOutcome('choice', resp, chrome.runtime.lastError?.message);
              }
            }
          );
        }
      }, delay);
      delay += 1200;
    });
    return { delay, skippedImages, skippedAudio };
  }

  // Records WHY a solve failed so the popup can tell "not logged in" / "daily
  // limit reached" / "network error" apart from "nothing happened".
  // Storage-only — never renders anything on the page (would break stealth).
  function reportSolveOutcome(stage, resp, lastErrMsg) {
    const err = lastErrMsg || resp?.error;
    if (!err) return;
    recordSolveStatus(resp?.limitReached ? 'limit' : 'error', err);
  }

  // Records the outcome of the most recent solve so the popup can show WHY
  // nothing happened. Stealth mode is silent by design, so without this a failed
  // solve and a blocked click look identical to the user — which is exactly what
  // made this so hard to pin down.
  function recordSolveStatus(kind, detail) {
    try {
      chrome.storage.local.set({ answerlyLastSolve: {
        ts: Date.now(), kind, detail: String(detail || '').slice(0, 200),
      }});
    } catch { /* context invalidated */ }
  }

  // ── Directly fill all fill-in-blank questions (stealth mode) ─────────────
  function stealthFillAll() {
    const questions = findQuestions();
    let delay = 0;
    // Stealth fill used to drop gated questions without a trace, so a student
    // in stealth had no way at all to learn which blanks were left empty.
    let stealthSkipped = 0;
    questions.forEach(qEl => {
      const hasChoices = !!qEl.querySelector('input[type="checkbox"], input[type="radio"]');
      const hasDropdown = !!qEl.querySelector('select');
      if (hasChoices || hasDropdown) return;

      const textInputs = Array.from(qEl.querySelectorAll('input, textarea')).filter(el => {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        return !['hidden','submit','button','checkbox','radio','file','image','reset'].includes(t) && !el.disabled;
      });
      if (!textInputs.length) return;
      if (textInputs[0].value && textInputs[0].value.trim()) return; // already answered

      const textEl = qEl.querySelector('.question_text, [data-question-text], .question-text, .formattedHtml');
      const qText = textEl ? textEl.innerText.trim() : '';
      if (!qText) return;
      // Same rule as Solve All: a blank whose answer is only in a figure can't be
      // filled from the text. Silent here by necessity — stealth shows no toast —
      // but leaving it empty beats typing in a confident wrong answer.
      if (needsScreenshotFor(qEl, qText)) { stealthSkipped++; return; }

      setTimeout(() => {
        sendSolve(
          { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: qText, options: [], isMultiSelect: false, blankCount: textInputs.length },
          (resp) => {
            if (!chrome.runtime.lastError && resp && !resp.error) {
              autoFillTextInput(textInputs, resp.answer, resp.answerParts, qEl);
              // Also write directly into TinyMCE / rich-text iframes
              for (const fr of qEl.querySelectorAll('iframe')) {
                try {
                  const doc = fr.contentDocument || fr.contentWindow?.document;
                  if (doc?.body?.isContentEditable) {
                    doc.body.focus();
                    if (gradualFillEnabled) {
                      gradualFill(doc.body, resp.answer);
                    } else {
                      doc.body.innerText = resp.answer;
                      ['input', 'change'].forEach(t =>
                        doc.body.dispatchEvent(new Event(t, { bubbles: true }))
                      );
                    }
                    break;
                  }
                } catch { /* cross-origin iframe — skip */ }
              }
            }
          }
        );
      }, delay);
      delay += 1200;
    });
    if (stealthSkipped) recordSkippedImages(stealthSkipped);
  }

  // ── Shared camera capture flow ─────────────────────────────────────────────
  // Shared by both injectButtons() (quiz solver active) and
  // injectCameraOnlyButtons() (screenshot stealth standalone).
  function doCameraCapture(triggerBtn, qEl, questionText) {
    // Watchdog: any dropped callback (MV3 worker teardown, a rejected crop, a
    // backend timeout) used to leave dataset.busy set forever, permanently
    // killing that camera button. Always release the lock.
    const releaseBusy = () => { triggerBtn.dataset.busy = ''; };
    const watchdog = setTimeout(releaseBusy, 90000);
    const done = () => { clearTimeout(watchdog); releaseBusy(); };

    sendSolve({ type: 'CAPTURE_SCREENSHOT' }, (captResp) => {
      if (chrome.runtime.lastError || !captResp || captResp.error) {
        done(); return;
      }
      showStealthSelectionOverlay(captResp.dataUrl, (region) => {
        cropStealthImage(captResp.dataUrl, region.x, region.y, region.w, region.h).catch(() => {
          done(); return null;
        }).then(croppedDataUrl => {
          if (!croppedDataUrl) { done(); return; }
          captureOverflowSlices(qEl, 2).then((extras) => {
          const payload = { type: 'SOLVE_SCREENSHOT_STEALTH', marks: readMarks(qEl), image: croppedDataUrl, questionText: (questionText.slice(0, 200) + dropdownOptionsNote(qEl)).slice(0, 900) };
          // Only send a list when there is actually more of the question to
          // send; one image stays one image, and one billed vision call.
          if (extras.length) payload.images = [croppedDataUrl].concat(extras);
          sendSolve(
            payload,
            (r) => {
              if (chrome.runtime.lastError || !r || r.error) {
                done(); return;
              }
              const answerLetter = (r.answer || '').toLowerCase().trim();
              let   answerText   = (r.answerText || '').trim();

              // Guard 1: discard raw JSON strings from undeployed/old backend
              // e.g. {"answer": "", "answerText": ""} should never be written to an editor
              if (/^\s*\{.*"answer"\s*:/.test(answerText)) answerText = '';

              // Guard 2: discard if AI returned the question text verbatim as the answer
              if (answerText && questionText) {
                const atNorm = answerText.toLowerCase().replace(/\s+/g, ' ').trim();
                const qtNorm = questionText.toLowerCase().replace(/\s+/g, ' ').trim();
                if (qtNorm.length > 20 && atNorm.slice(0, 60) === qtNorm.slice(0, 60)) answerText = '';
              }

              // Essay fallback: if screenshot gave nothing useful AND there's a TinyMCE iframe,
              // fall back to the text-based solver — this always produces a proper written answer
              if (!answerText && !answerLetter) {
                const richIframes = Array.from(qEl.querySelectorAll('iframe')).filter(fr => {
                  try { const d = fr.contentDocument || fr.contentWindow?.document; return !!(d?.body); }
                  catch { return false; }
                });
                if (richIframes.length) {
                  sendSolve(
                    { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options: [], isMultiSelect: false },
                    (resp) => {
                      done();
                      if (!chrome.runtime.lastError && resp && !resp.error && resp.answer) {
                        try {
                          const doc = richIframes[0].contentDocument || richIframes[0].contentWindow?.document;
                          if (doc?.body) {
                            doc.body.focus();
                            if (gradualFillEnabled) {
                              gradualFill(doc.body, resp.answer, () => {
                                triggerBtn.dataset.opened = 'true';
                              });
                            } else {
                              doc.body.innerText = resp.answer;
                              ['input', 'change'].forEach(t =>
                                doc.body.dispatchEvent(new Event(t, { bubbles: true }))
                              );
                              triggerBtn.dataset.opened = 'true';
                            }
                          }
                        } catch { /* cross-origin iframe */ }
                      }
                    }
                  );
                  return; // busy cleared inside callback above
                }
                done();
                return;
              }

              // ── Normal fill path ──────────────────────────────────────────
              done();
              const textParts = answerText
                ? answerText.split('|').map(p => p.trim()).filter(Boolean)
                : [];
              const selects = Array.from(qEl.querySelectorAll('select'));
              let matched   = false;
              const matchParts = textParts.map(answerHeadline);
              if (textParts.length > 0) matched = autoSelectAnswer(qEl, matchParts.join(", "), matchParts);
              if (!matched && answerLetter && /^[a-h](,\s*[a-h])*$/.test(answerLetter))
                matched = autoSelectAnswer(qEl, answerLetter);
              if (selects.length > 0 && textParts.length > 0) {
                let anyDropdown = false;
                if (textParts.length === selects.length) {
                  // Through liveSelect: the first fill's change event can make
                  // Canvas re-render and detach the rest of this list.
                  selects.forEach((sel, i) => {
                    const lv = liveSelect(sel, qEl);
                    if (lv && autoSelectDropdown(lv, textParts[i])) anyDropdown = true;
                  });
                } else {
                  // Never fan one part across every dropdown. This branch used to
                  // try each part against each <select>, and autoSelectDropdown
                  // returns on its first hit, so a single part was written into
                  // every dropdown that would accept it. On a matching question
                  // that is the "every row got the same answer" report.
                  //
                  // The counts disagree mainly when rows sit below the fold and
                  // never made it into the capture, so the model answered fewer
                  // rows than the page has. Each part now claims at most one
                  // dropdown: the first still-unset one that actually offers it.
                  // Rows we have no answer for stay blank, which is visible and
                  // correctable, unlike a confidently wrong duplicate.
                  const claimed = new Set();
                  textParts.forEach(part => {
                    const want = part.trim().toLowerCase();
                    const sel  = selects.find(s =>
                      !claimed.has(s) && s.selectedIndex <= 0 &&
                      Array.from(s.options).some(o => o.text.trim().toLowerCase() === want));
                    const lv = sel ? liveSelect(sel, qEl) : null;
                    if (lv && autoSelectDropdown(lv, part)) { claimed.add(sel); anyDropdown = true; }
                  });
                }
                if (anyDropdown) matched = true;
              }
              if (!matched && textParts.length > 0) {
                const inputs = Array.from(
                  qEl.querySelectorAll('input[type="text"], input[type="number"], input:not([type]), textarea')
                ).filter(el => el.type !== 'hidden' && !el.disabled && (el.offsetWidth || el.offsetHeight));
                if (inputs.length) matched = autoFillTextInput(inputs, textParts.join('; '), textParts, qEl);
              }
              if (!matched && textParts.length > 0) {
                // Strip **markdown bold**. The stealth prompt asks for plain
                // text and mostly gets it, but a headline figure does come back
                // wrapped in asterisks, and writing those into an essay box is
                // visibly not something a student typed. Measured against the
                // shipped code in a browser on 2026-10-07: without this the box
                // read "**411.7 frogs** The population is above...".
                const essay = textParts[0].replace(/\*\*/g, '').trim();
                const writeInto = (el) => {
                  el.focus();
                  if (gradualFillEnabled) {
                    gradualFill(el, essay);
                  } else {
                    el.innerText = essay;
                    ['input', 'change'].forEach(t =>
                      el.dispatchEvent(new Event(t, { bubbles: true }))
                    );
                  }
                };
                // Strict pass then loose, matching newQuizSolver.js: prefer a
                // frame whose body is genuinely editable so an essay cannot
                // land in some unrelated same-origin iframe, but keep the
                // original any-body behaviour as a fallback so no editor that
                // worked before stops working now.
                // Same three-step order as newQuizSolver.js: an iframe whose
                // body is genuinely editable, then a contenteditable element,
                // then any same-origin iframe. The last step is the behaviour
                // this file has always had, kept so nothing that worked before
                // regresses, but demoted below contenteditable so a non-editor
                // frame embedded in the question cannot swallow the answer.
                const frames = Array.from(qEl.querySelectorAll('iframe'));
                const tryFrames = (strict) => {
                  for (const iframe of frames) {
                    try {
                      const doc = iframe.contentDocument || iframe.contentWindow?.document;
                      if (!doc?.body) continue;
                      if (strict && !(doc.body.isContentEditable || doc.designMode === 'on')) continue;
                      writeInto(doc.body); matched = true; return;
                    } catch { /* cross-origin iframe — skip */ }
                  }
                };
                tryFrames(true);
                if (!matched) {
                  const ce = qEl.querySelector('[contenteditable="true"], [contenteditable=""]');
                  if (ce) { try { writeInto(ce); matched = true; } catch {} }
                }
                if (!matched) tryFrames(false);
              }
              // Mark the question solved so Solve All leaves it alone. Without
              // this the camera's answer was invisible to solveAllDirect(), which
              // re-solved the same question from its text and overwrote a correct
              // vision answer with a guess — including on its own automatic second
              // pass, so it happened with no further click from the student.
              if (matched) { triggerBtn.dataset.opened = 'true'; markSolved(qEl); }
            }
          );
          });
        });
      }, () => { done(); });
    });
  }

  // ── Camera-only injection (screenshot stealth without quiz solver) ──────────
  // Injects an invisible camera button on every question so screenshot stealth
  // works regardless of whether the quiz solver is active.
  function injectCameraOnlyButtons() {
    if (!screenshotStealthActive) return;
    injectStyles();
    const questions = findQuestions();
    questions.forEach(qEl => {
      if (qEl.querySelector('.answerly-cam-only')) return; // already injected
      const textEl = qEl.querySelector('.question_text, [data-question-text], .question-text, .formattedHtml');
      const questionText = stemOrFallback(qEl, textEl ? textEl.innerText.trim() : '');
      if (!questionText) return;
      const header =
        qEl.querySelector('.question_name') ||
        qEl.querySelector('.question-header') ||
        qEl.querySelector('.header') ||
        qEl.firstElementChild;
      if (!header) return;

      const camBtn = document.createElement('button');
      camBtn.type      = 'button';
      camBtn.className = `answerly-btn answerly-invisible answerly-cam-btn answerly-cam-only ${INJECTED}`;
      camBtn.title     = '';
      camBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`;
      header.appendChild(camBtn);

      camBtn.addEventListener('mouseenter', () => {
        document.getElementById('answerly-stealth-tip')?.remove();
        const tip = document.createElement('div');
        tip.id          = 'answerly-stealth-tip';
        tip.className   = 'answerly-cam-tooltip';
        tip.textContent = '📸 Screenshot';
        document.body.appendChild(tip);
        const r = camBtn.getBoundingClientRect();
        tip.style.left = r.left + 'px';
        tip.style.top  = (r.top - 26) + 'px';
      });
      camBtn.addEventListener('mouseleave', () => {
        document.getElementById('answerly-stealth-tip')?.remove();
      });

      camBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (shouldIgnoreCamClick(camBtn)) return;
        camBtn.dataset.busy = 'true';
        doCameraCapture(camBtn, qEl, questionText);
      });
    });
  }

  // ── Cleanup ────────────────────────────────────────────────────────────────
  function removeAll() {
    document.querySelectorAll(`.${INJECTED}`).forEach(el => el.remove());
    observer?.disconnect();
    observer = null;
  }

  // True when a mutation batch only describes nodes we injected ourselves.
  // Reacting to those re-enters injection and re-triggers the observer, which is
  // how the page ended up scanning in a tight loop and starving itself of CPU.
  function isOurNode(n) {
    if (n.nodeType !== 1) return false;
    if (n.id === 'answerly-stealth-tip' || n.id === 'answerly-stealth-overlay') return true;
    const cl = n.classList;
    return !!cl && (cl.contains(INJECTED) || cl.contains('answerly-card') ||
                    cl.contains('answerly-btn') || cl.contains('answerly-cam-tooltip'));
  }

  // Only our own ADDITIONS are safe to ignore — that is what stops the injection
  // loop. A REMOVAL always triggers a re-check, including of our own nodes: a
  // batch where Canvas dropped an injected button is byte-identical to one of
  // our own teardowns, so treating it as "ours" leaves the button gone. The 2s
  // timer below used to paper over that here; New Quizzes has no such timer and
  // the button stayed gone until a reload. Re-injection is idempotent.
  function isSelfMutation(records) {
    for (const r of records) {
      for (const n of r.removedNodes) if (n.nodeType === 1) return false;
      for (const n of r.addedNodes)   if (n.nodeType === 1 && !isOurNode(n)) return false;
    }
    return true;
  }

  function startObserver() {
    if (observer) return;
    if (!document.body) return;   // nothing to observe yet — render() retries on sync
    let scheduled = false;
    observer = new MutationObserver((records) => {
      if (isSelfMutation(records)) return;   // never react to our own DOM writes
      if (scheduled) return;                 // coalesce bursts into one pass
      scheduled = true;
      setTimeout(() => {
        scheduled = false;
        if (solverActive) injectButtons();
        else if (screenshotStealthActive) injectCameraOnlyButtons();
      }, 250);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Both are now thin aliases over the reconciler: storage is authoritative, so
  // there is no separate "activate" state to get out of sync with it.
  function activate()   { syncState(true); }
  function deactivate() { syncState(true); }

  chrome.runtime.onMessage.addListener((msg) => {
    switch (msg.type) {
      // These messages carry no information storage doesn't already have — the
      // popup always writes storage BEFORE sending — so every one of them just
      // triggers a re-read. A message that lands on an already-loaded document
      // now REPAIRS stale state instead of being ignored.
      case 'ANSWERLY_SYNC':
      case 'QUIZ_SOLVER_ON':  case 'QUIZ_SOLVER_OFF':
      case 'QUIZ_STEALTH_ON': case 'QUIZ_STEALTH_OFF':
      case 'SS_STEALTH_ON':   case 'SS_STEALTH_OFF':
        syncState();
        return;
      case 'SOLVE_ALL':
        handleSolveAll();
        return;
    }
  });

  // React to state written by the popup/customize page — including in tabs that
  // were not focused when the toggle happened (messages only reach the active tab).
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;

    if (changes.answerlyQuizActive !== undefined ||
        changes.answerlyQuizStealthActive !== undefined ||
        changes.answerlyScreenshotActive !== undefined ||
        changes.answerlyScreenshotStealthActive !== undefined ||
        changes.answerlySession !== undefined) {
      syncState();
      return;
    }

    const themeKey = currentCode ? 'answerlyTheme_' + currentCode : 'answerlyTheme';
    if (changes[themeKey]) {
      theme = { ...DEFAULT_THEME, ...changes[themeKey].newValue };
      applyThemeVars();
      // An answer already on screen keeps the colours it was built with, so a
      // theme change left a black box sitting inside a freshly pale card.
      document.querySelectorAll('.answerly-answer-row').forEach(r => {
        r.style.setProperty('background', answerBgFor(theme), 'important');
        r.style.setProperty('border-color', theme.cardBorder, 'important');
        r.querySelectorAll('.answerly-answer-text').forEach(t => {
          t.style.setProperty('color', theme.answerColor, 'important');
          t.style.setProperty('font-weight', String(theme.answerWeight || DEFAULT_THEME.answerWeight), 'important');
        });
      });
      render();                        // live theme update
    }
  });

  // Bootstrap — storage is the single source of truth.
  // Wait for document.body: background injection can run before it exists, and
  // rendering into a missing body silently produced "no buttons until I re-toggle".
  (function boot() {
    if (document.body) { syncState(true); return; }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => syncState(true), { once: true });
    } else {
      setTimeout(boot, 50);
    }
  })();

  // Safety net: Canvas can render or replace question DOM after we first run.
  // Re-assert the correct buttons periodically while a tool is active, so a
  // missed mutation can never leave the page with nothing on it.
  // Rebuild any button whose baked-in behaviour no longer matches the live mode.
  // Without this, a button built in one mode kept that mode's click handler for
  // the life of the page, so clicking a "stealth" question could run normal-mode
  // logic (or nothing useful) — and only a manual off/on toggle, which destroys
  // and recreates the buttons, put it right.
  function repairStaleModeButtons() {
    if (!solverActive) return false;
    const want = stealthHidden ? 'stealth' : 'normal';
    const stale = document.querySelector(
      `.answerly-btn.${INJECTED}:not(.answerly-cam-btn):not([data-mode="${want}"])`
    );
    if (!stale) return false;
    render();          // tear down and re-inject with the correct handlers
    return true;
  }

  // ── Extension updated out from under this page ─────────────────────────────
  // Updating, reloading or disabling the extension orphans every content script
  // already running in an open tab: chrome.runtime.id goes undefined and no
  // chrome.* call can ever succeed again. That used to happen in total silence.
  // The screenshot panel and its capture overlay were torn down mid-selection,
  // and the solver buttons stayed on the page but did nothing when clicked —
  // both of which read as the extension breaking in the middle of a quiz. A
  // student reported exactly that on 2026-10-10 while sitting one: "it would go
  // from the red cursor back to the normal cursor really fast". Publishing an
  // update is itself what triggers it, so every release caused a wave of this.
  //
  // The page's DOM still belongs to us after the context dies, so say what
  // happened instead of vanishing. location.reload() needs no chrome API, so
  // the button still works. The element id is shared by all three content
  // scripts: whichever notices first puts the notice up and the others find it
  // already there, so a page running the solver and the screenshot tool at once
  // still only shows one.
  function answerlyContextLost() {
    try { return !(chrome.runtime && chrome.runtime.id); } catch (e) { return true; }
  }
  function showAnswerlyReloadNotice() {
    try {
      if (!document.body) return;
      if (document.getElementById('answerly-reload-notice')) return;
      // Dismissal has to outlive this function: the reconciler calls back every
      // second or two, so a flag held in one script's scope would just put the
      // notice straight back, and a per-script flag would let the other two
      // re-raise it anyway. The marker goes on <html>, which all three share.
      if (document.documentElement.getAttribute('data-answerly-reload-dismissed')) return;
      var box = document.createElement('div');
      box.id = 'answerly-reload-notice';
      // Inline styles on purpose: the extension's own stylesheet may already be
      // gone, and nothing can be injected any more.
      box.setAttribute('style',
        'position:fixed;top:16px;left:50%;transform:translateX(-50%);' +
        'z-index:2147483647;background:#1a1a22;color:#f0f0f5;' +
        'border:1px solid #7c5cfc;border-radius:12px;padding:12px 14px;' +
        'box-shadow:0 10px 30px rgba(0,0,0,.5);max-width:340px;' +
        'font:13px -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;');
      var title = document.createElement('div');
      title.setAttribute('style', 'font-weight:700;margin-bottom:4px;color:#c4b5fd;');
      title.textContent = 'Answerly was updated';
      var msg = document.createElement('div');
      msg.setAttribute('style', 'color:#c0c0d8;line-height:1.45;margin-bottom:10px;');
      msg.textContent = 'Reload this page to keep using it. Your quiz answers are not affected.';
      var row = document.createElement('div');
      row.setAttribute('style', 'display:flex;gap:8px;');
      var go = document.createElement('button');
      go.type = 'button';
      go.textContent = 'Reload page';
      go.setAttribute('style',
        'flex:1;padding:7px 10px;border-radius:8px;border:none;background:#7c5cfc;' +
        'color:#fff;font-weight:700;font-size:12px;cursor:pointer;');
      go.addEventListener('click', function () { location.reload(); });
      var no = document.createElement('button');
      no.type = 'button';
      no.textContent = 'Dismiss';
      no.setAttribute('style',
        'padding:7px 10px;border-radius:8px;border:1px solid #2e2e3e;' +
        'background:transparent;color:#8888a0;font-size:12px;cursor:pointer;');
      no.addEventListener('click', function () {
        try { document.documentElement.setAttribute('data-answerly-reload-dismissed', '1'); } catch (e) {}
        box.remove();
      });
      row.appendChild(go);
      row.appendChild(no);
      box.appendChild(title);
      box.appendChild(msg);
      box.appendChild(row);
      document.body.appendChild(box);
    } catch (e) { /* context is gone; nothing further is possible */ }
  }

  let recheckPending = false;
  setInterval(() => {
    if (answerlyContextLost()) { showAnswerlyReloadNotice(); return; }
    if (!stateReady) return;
    if (repairStaleModeButtons()) return;
    if (solverActive)                 { injectStyles(); injectButtons(); startObserver(); try { getRelatedQuestions(); } catch {} maybeShowNotesNudge(); }
    else if (screenshotStealthActive) { injectStyles(); injectCameraOnlyButtons(); startObserver(); }
    else {
      // Nothing is supposed to be on the page. Re-verify against storage every
      // so often so a single bad read can never leave the page permanently bare.
      if (!recheckPending) {
        recheckPending = true;
        setTimeout(() => { recheckPending = false; syncState(true); }, 3000);
      }
    }
  }, 2000);

  // Every Instructure quiz-lti host, any region, and nothing else.
  function isQuizLtiOrigin(origin) {
    try {
      return /^quiz-lti-[a-z0-9-]+\.instructure\.com$/i.test(new URL(origin).hostname);
    } catch { return false; }
  }

  // ── New Quizzes iframe overlay relay ──────────────────────────────────────
  // newQuizSolver.js runs inside the quiz-lti cross-origin iframe where
  // `position:fixed` is clipped to iframe bounds, making the overlay tiny.
  // Solution: the iframe posts the captured dataUrl here; the parent page shows
  // the full-screen overlay, then posts the selected region coordinates back.
  window.addEventListener('message', (e) => {
    if (!e.data || e.data.type !== 'ANSWERLY_NQ_SHOW_OVERLAY') return;
    // Only accept messages from a quiz-lti origin. Instructure runs one per
    // region (iad, dub, syd, sin, fra...), so pinning to iad silently dropped
    // the relay everywhere else. Matched on the parsed hostname, not with
    // includes(): "quiz-lti-iad-prod.instructure.com.example.net" contains the
    // old string and would have passed.
    if (e.origin && !isQuizLtiOrigin(e.origin)) return;
    const dataUrl = e.data.dataUrl;
    if (!dataUrl) return;
    injectStyles(); // ensure overlay CSS is present
    showStealthSelectionOverlay(
      dataUrl,
      (region) => {
        e.source.postMessage({
          type:          'ANSWERLY_NQ_REGION_SELECTED',
          x:             region.x,
          y:             region.y,
          w:             region.w,
          h:             region.h,
          viewportWidth:  window.innerWidth,
          viewportHeight: window.innerHeight,
        }, '*');
      },
      () => {
        e.source.postMessage({ type: 'ANSWERLY_NQ_REGION_CANCELLED' }, '*');
      }
    );
  });

})();
} // end guard
