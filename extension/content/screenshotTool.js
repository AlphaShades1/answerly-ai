// ── Answerly AI — Screenshot Tool Content Script ─────────────────────────────────
if (window.__answerlyScreenshotLoaded) { /* already running */ } else {
window.__answerlyScreenshotLoaded = true;

(function () {
  'use strict';

  let widgetEl    = null;
  // Cropped selections for ONE question, in the order they were taken. More than
  // one lets a student send a passage on one screen and its choices on the next.
  const MAX_CAPTURES = 3;
  let captures    = [];
  let answered    = false; // last send succeeded: the next capture starts a new question
  let isDragging  = false;
  let dragStartX = 0, dragStartY = 0, widgetStartX = 0, widgetStartY = 0;

  // ── Styles ─────────────────────────────────────────────────────────────────
  function injectStyles() {
    if (document.getElementById('answerly-ss-styles')) return;
    const s = document.createElement('style');
    s.id = 'answerly-ss-styles';
    s.textContent = `
      #answerly-ss-widget {
        position: fixed; bottom: 20px; right: 20px; width: 310px;
        background: var(--a-bg,#0f0f12); border: 1px solid var(--a-border,#2e2e3e); border-radius: 14px;
        box-shadow: 0 12px 40px rgba(0,0,0,.6), 0 0 0 1px rgba(124,92,252,.2);
        z-index: 2147483647; color: var(--a-text,#f0f0f5);
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        font-size: 13px; user-select: none;
      }
      #answerly-ss-widget.answerly-stealth-hidden { visibility:hidden!important; opacity:0!important; }
      /* The widget stacks ABOVE the selection overlay, so without this it ate the
         mousedown/mouseup of any drag that touched it and the selection never
         completed — the overlay just hung there. */
      #answerly-ss-widget.answerly-ss-inert { pointer-events:none !important; }

      .answerly-ss-topbar {
        display:flex; align-items:center; justify-content:space-between;
        padding:10px 12px 8px; border-bottom:1px solid var(--a-border,#2e2e3e); cursor:grab;
      }
      .answerly-ss-topbar:active { cursor:grabbing; }
      .answerly-ss-drag  { font-size:16px; color:var(--a-muted,#555570); pointer-events:none; }
      .answerly-ss-title { font-size:11px; font-weight:700; letter-spacing:.5px; color:var(--a-accent,#7c5cfc); text-transform:uppercase; }
      .answerly-ss-close {
        background:none; border:none; color:var(--a-muted,#555570); cursor:pointer;
        font-size:16px; line-height:1; padding:3px 5px; border-radius:4px;
        display:flex; align-items:center; transition:color .15s;
      }
      .answerly-ss-close:hover { color:var(--a-text,#f0f0f5); }

      .answerly-ss-preview {
        margin:10px 12px; height:160px; background:var(--a-well,#0a0a0e);
        border:1px solid var(--a-border,#2e2e3e); border-radius:8px;
        display:flex; align-items:center; justify-content:center; overflow:hidden; position:relative;
        cursor:pointer;
      }
      .answerly-ss-preview:hover { border-color:var(--a-accent,#4a4a60); }
      .answerly-ss-preview img { width:100%; height:100%; object-fit:contain; border-radius:7px; }
      .answerly-ss-placeholder { display:flex; flex-direction:column; align-items:center; gap:6px; color:var(--a-muted,#555570); font-size:11px; }
      .answerly-ss-thumbs { display:none; width:100%; height:100%; gap:6px; padding:6px; box-sizing:border-box; cursor:default; }
      .answerly-ss-thumb { position:relative; flex:1; min-width:0; background:var(--a-well,#111118); border:1px solid var(--a-border,#2e2e3e); border-radius:6px; overflow:hidden; }
      .answerly-ss-thumb img { width:100%; height:100%; object-fit:contain; border-radius:0; }
      .answerly-ss-thumb-n {
        position:absolute; top:4px; left:4px; min-width:16px; height:16px; padding:0 4px; box-sizing:border-box;
        border-radius:8px; background:var(--a-accent,#7c5cfc); color:#fff; font-size:10px; font-weight:700;
        display:flex; align-items:center; justify-content:center;
      }
      .answerly-ss-thumb-x {
        position:absolute; top:3px; right:3px; width:18px; height:18px; border-radius:50%;
        border:none; background:rgba(0,0,0,.7); color:#fff; font-size:12px; line-height:1;
        cursor:pointer; display:flex; align-items:center; justify-content:center; padding:0;
      }
      .answerly-ss-thumb-x:hover { background:#f05454; }
      .answerly-ss-placeholder svg { opacity:.4; }

      .answerly-ss-response {
        margin:0 12px 10px; background:var(--a-field,#1a1a22); border:1px solid var(--a-border,#2e2e3e);
        border-radius:8px; padding:10px 12px; font-size:12px; line-height:1.6;
        color:var(--a-text,#d0d0e0); max-height:200px; overflow-y:auto; display:none; user-select:text;
      }
      .answerly-ss-response::-webkit-scrollbar { width:4px; }
      .answerly-ss-response::-webkit-scrollbar-thumb { background:var(--a-border,#3a3a50); border-radius:2px; }
      .answerly-ss-resp-hdr { font-size:10px; font-weight:700; letter-spacing:.5px; color:var(--a-accent,#7c5cfc); text-transform:uppercase; margin-bottom:6px; }

      .answerly-ss-ctx { margin:0 12px 10px; }
      .answerly-ss-ctx textarea {
        width:100%; background:var(--a-field,#1a1a22); border:1px solid var(--a-border,#2e2e3e); border-radius:8px;
        padding:11px 12px; color:var(--a-text,#f0f0f5); font-size:13px; outline:none; transition:border-color .15s;
        box-sizing:border-box; resize:vertical; min-height:52px; line-height:1.5;
        font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
      }
      .answerly-ss-ctx textarea::placeholder { color:var(--a-muted,#555570); }
      .answerly-ss-ctx textarea:focus { border-color:var(--a-accent,#7c5cfc); }

      .answerly-ss-actions { display:flex; gap:8px; padding:0 12px 12px; }
      .answerly-ss-btn {
        flex:1; padding:9px 8px; border-radius:8px; border:1px solid var(--a-btn,#2e2e3e);
        background:var(--a-field,#1a1a22); color:var(--a-btn,#f0f0f5); font-size:12px; font-weight:600;
        cursor:pointer; display:flex; align-items:center; justify-content:center; gap:5px;
        transition:background .15s, border-color .15s;
      }
      .answerly-ss-btn:hover:not(:disabled) { background:var(--a-field,#22222e); border-color:var(--a-accent,#4a4a60); }
      .answerly-ss-btn:disabled { opacity:.45; cursor:not-allowed; }
      .answerly-ss-send { background:var(--a-accent,#7c5cfc); border-color:var(--a-accent,#7c5cfc); color:var(--a-on-accent,#fff); }
      .answerly-ss-send:hover:not(:disabled) { background:var(--a-accent,#9171fd); border-color:var(--a-accent,#9171fd); }

      .answerly-ss-spinner {
        width:11px; height:11px; border:2px solid rgba(255,255,255,.3);
        border-top-color:#fff; border-radius:50%; animation:answerly-ss-spin .6s linear infinite; flex-shrink:0;
      }
      @keyframes answerly-ss-spin { to { transform:rotate(360deg); } }

      .answerly-ss-error { margin:0 12px 8px; font-size:11px; color:#f05454; display:none; }

      /* ── Selection overlay ── */
      #answerly-select-overlay {
        position: fixed; top:0; left:0; width:100vw; height:100vh;
        z-index: 2147483646; cursor: none; user-select:none;
        -webkit-user-select:none;
      }
      #answerly-select-overlay canvas {
        position:absolute; top:0; left:0; display:block;
      }
      #answerly-select-hint {
        position:absolute; bottom:24px; left:50%; transform:translateX(-50%);
        background:rgba(0,0,0,.75); color:#fff; padding:8px 18px;
        border-radius:20px; font-size:13px; font-family:sans-serif;
        pointer-events:none; white-space:nowrap;
        border:1px solid rgba(124,92,252,.4);
      }
    `;
    document.head.appendChild(s);
  }

  // ── Theme ──────────────────────────────────────────────────────────────────
  // The widget used to be a fixed dark panel, which is conspicuous on a white
  // LMS page no matter how the quiz cards are themed. Its stylesheet now reads
  // CSS variables and this sets them from the saved theme, so it blends the
  // same way everything else does.
  const SS_DEFAULT_THEME = {
    accentColor: '#7c5cfc', cardBg: '#0f0f12', cardBorder: '#2e2e3e',
    answerBg: '#1a1a22', answerColor: '#f0f0f5', hintColor: '#555570',
    buttonColor: '#f0f0f5',
    // Card Opacity covers this widget too. Absent here, t.opacity came back
    // undefined and the panel silently stayed solid.
    opacity: 100,
  };
  let ssTheme = { ...SS_DEFAULT_THEME };
  // Lowest opacity the screenshot panel may be driven to and still be usable.
  const SS_MIN_OPACITY = 0.35;
  // True only while the student is actually dragging out a selection.
  let selectionInProgress = false;

  // The drag box was always purple with a red crosshair, whatever the student
  // had themed. Its colours and opacity now live in the same saved theme as
  // everything else (Customize page). quizSolver.js and newQuizSolver.js
  // carry the same helper for the stealth camera's box, so all three agree.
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

  // White text vanishes on a pale accent, so pick the readable one instead of
  // assuming the button is always dark.
  function ssReadableOn(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return '#fff';
    const n = parseInt(m[1], 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 0.45 ? '#111118' : '#ffffff';
  }


  // Same legacy case as the quiz cards: a theme saved before answerBg existed
  // must not drop a dark well into a pale panel.
  function ssAnswerBg(t) {
    if (t && t.answerBg) return t.answerBg;
    const bg = (t && t.cardBg) || SS_DEFAULT_THEME.cardBg;
    const m = /^#?([0-9a-f]{6})$/i.exec(String(bg).trim());
    if (!m) return SS_DEFAULT_THEME.answerBg;
    const n = parseInt(m[1], 16);
    const l = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return (0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]) > 0.4 ? '#ffffff' : SS_DEFAULT_THEME.answerBg;
  }
  function applySsTheme() {
    if (!widgetEl) return;
    const t = ssTheme || SS_DEFAULT_THEME;
    const vars = {
      '--a-bg':        t.cardBg      || SS_DEFAULT_THEME.cardBg,
      '--a-border':    t.cardBorder  || SS_DEFAULT_THEME.cardBorder,
      '--a-text':      t.answerColor || SS_DEFAULT_THEME.answerColor,
      '--a-accent':    t.accentColor || SS_DEFAULT_THEME.accentColor,
      '--a-muted':     t.hintColor   || SS_DEFAULT_THEME.hintColor,
      '--a-field':     ssAnswerBg(t),
      '--a-well':      ssAnswerBg(t),
      '--a-btn':       t.buttonColor  || SS_DEFAULT_THEME.buttonColor,
      '--a-on-accent': ssReadableOn(t.accentColor || SS_DEFAULT_THEME.accentColor),
      // The bold answer line. It was hardcoded to #fff, which is invisible on
      // any pale theme - the 'canvas' preset puts a white well behind it, so
      // the one line that matters could only be read by selecting it. The
      // default is now whatever is readable against the well it actually sits
      // on, and ssAnswerColor overrides that when the student picks one.
      '--a-bold':    t.ssAnswerColor || ssReadableOn(ssAnswerBg(t)),
      '--a-bold-op': String((t.ssAnswerOpacity == null ? 100 : t.ssAnswerOpacity) / 100),
    };
    for (const k in vars) widgetEl.style.setProperty(k, vars[k]);

    // The Card Opacity slider is advertised as covering this panel: Customize
    // fades its mock screenshot widget with the same value, under a comment
    // claiming it is "painted from the same values applySsTheme() uses". It
    // was not - opacity was never applied here at all, so a student who turned
    // it down to make the tool discreet saw the preview fade and the real
    // panel stay solid. Reported by a customer who assumed it was broken.
    //
    // Deliberately NOT !important: the stealth-hidden rule sets
    // opacity:0!important and has to keep winning over this.
    // Floored, unlike the quiz card. "Ghost (Invisible)" is opacity 0, which is
    // the right answer for a card you only need to READ and a disastrous one for
    // a panel you have to find, click and drag in - at 0 the tool is simply gone
    // and looks broken. The floor keeps every setting usable while still letting
    // it go properly faint, which is all the discreetness anyone asked for.
    const ssOp = (t.opacity == null ? 100 : Number(t.opacity));
    const ssClamped = Math.max(0, Math.min(100, isNaN(ssOp) ? 100 : ssOp)) / 100;
    widgetEl.style.opacity = String(Math.max(SS_MIN_OPACITY, ssClamped));
  }

  function loadSsTheme(cb) {
    chrome.storage.local.get('answerlySession', (sess) => {
      const code = sess && sess.answerlySession && sess.answerlySession.code;
      const key  = code ? 'answerlyTheme_' + code : 'answerlyTheme';
      chrome.storage.local.get(key, (t) => {
        ssTheme = { ...SS_DEFAULT_THEME, ...((t && t[key]) || {}) };
        applySsTheme();
        if (cb) cb();
      });
    });
  }

  // ── Widget ─────────────────────────────────────────────────────────────────
  function buildWidget() {
    if (document.getElementById('answerly-ss-widget')) return;
    injectStyles();

    widgetEl = document.createElement('div');
    widgetEl.id = 'answerly-ss-widget';
    applySsTheme();
    loadSsTheme();
    widgetEl.innerHTML = `
      <div class="answerly-ss-topbar" id="answerly-ss-topbar">
        <span class="answerly-ss-drag">⊹</span>
        <span class="answerly-ss-title">Answerly AI — Screenshot</span>
        <button type="button" class="answerly-ss-close" id="answerly-ss-close">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>

      <div class="answerly-ss-preview" id="answerly-ss-preview">
        <div class="answerly-ss-placeholder" id="answerly-ss-ph">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
          Drag to select an area
        </div>
        <img id="answerly-ss-img" src="" style="display:none" alt="Screenshot selection" />
        <div class="answerly-ss-thumbs" id="answerly-ss-thumbs"></div>
      </div>

      <div class="answerly-ss-response" id="answerly-ss-resp">
        <div class="answerly-ss-resp-hdr">Answerly AI Answer</div>
        <div id="answerly-ss-resp-text"></div>
      </div>

      <div class="answerly-ss-ctx">
        <textarea id="answerly-ss-ctx" placeholder="Add context (optional)…"></textarea>
      </div>

      <div class="answerly-ss-error" id="answerly-ss-err"></div>

      <div class="answerly-ss-actions">
        <button type="button" class="answerly-ss-btn" id="answerly-ss-capture">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
          Select Area
        </button>
        <button type="button" class="answerly-ss-btn answerly-ss-send" id="answerly-ss-send" disabled>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"/></svg>
          Send
        </button>
      </div>`;

    document.body.appendChild(widgetEl);
    bindEvents();
  }

  // ── Drag widget ────────────────────────────────────────────────────────────
  function bindEvents() {
    document.getElementById('answerly-ss-close').addEventListener('click', () => {
      deactivate();
      // Clear the stealth flag too. Leaving it stranded `true` made invisible
      // camera buttons keep appearing on later pages even though the toggle was off.
      chrome.storage.local.set({
        answerlyScreenshotActive: false,
        answerlyScreenshotStealthActive: false,
      });
    });
    document.getElementById('answerly-ss-topbar').addEventListener('mousedown', startWidgetDrag);
    document.getElementById('answerly-ss-capture').addEventListener('click', startCapture);
    // An empty preview is a big "take a screenshot" target. Once something is
    // captured it shows the selections instead, and clicking it must not start
    // a new capture on top of them.
    document.getElementById('answerly-ss-preview').addEventListener('click', (e) => {
      const x = e.target.closest('.answerly-ss-thumb-x');
      if (x) { e.stopPropagation(); removeCapture(Number(x.dataset.i)); return; }
      if (captures.length === 0 || answered) startCapture();
    });
    document.getElementById('answerly-ss-send').addEventListener('click', doSend);
  }

  function startWidgetDrag(e) {
    if (e.target.closest('button')) return;
    isDragging = true;
    const r = widgetEl.getBoundingClientRect();
    dragStartX = e.clientX; dragStartY = e.clientY;
    widgetStartX = r.left;  widgetStartY = r.top;
    document.addEventListener('mousemove', onWidgetDrag);
    document.addEventListener('mouseup',   stopWidgetDrag);
    e.preventDefault();
  }
  function onWidgetDrag(e) {
    if (!isDragging) return;
    const l = Math.max(0, Math.min(window.innerWidth  - widgetEl.offsetWidth,  widgetStartX + e.clientX - dragStartX));
    const t = Math.max(0, Math.min(window.innerHeight - widgetEl.offsetHeight, widgetStartY + e.clientY - dragStartY));
    widgetEl.style.left = l+'px'; widgetEl.style.top = t+'px';
    widgetEl.style.right = 'auto'; widgetEl.style.bottom = 'auto';
  }
  function stopWidgetDrag() {
    isDragging = false;
    document.removeEventListener('mousemove', onWidgetDrag);
    document.removeEventListener('mouseup',   stopWidgetDrag);
  }

  // ── Capture + Selection overlay ────────────────────────────────────────────
  function startCapture() {
    // A new capture after an answer is a new question, not another page of the old one.
    if (answered) { captures = []; answered = false; }
    if (captures.length >= MAX_CAPTURES) return;
    const btn = document.getElementById('answerly-ss-capture');
    btn.disabled = true;
    btn.textContent = 'Capturing…';

    // Hide widget briefly so it doesn't appear in screenshot
    widgetEl.style.visibility = 'hidden';

    setTimeout(() => {
      chrome.runtime.sendMessage({ type: 'CAPTURE_SCREENSHOT' }, (resp) => {
        widgetEl.style.visibility = 'visible';
        renderCaptureButton();

        if (!resp || resp.error) { showErr(resp?.error || 'Capture failed.'); return; }

        // Show selection overlay on top of page
        showSelectionOverlay(resp.dataUrl, (region) => {
          cropImage(resp.dataUrl, region.x, region.y, region.w, region.h).then(cropped => {
            if (captures.length >= MAX_CAPTURES) return;
            captures.push(cropped);
            showPreview();
          });
        }, (reason) => {
          // Esc is a deliberate cancel and stays quiet; a selection too small to
          // crop is a mistake the student needs told about.
          if (reason === 'too-small') showErr('Nothing selected — drag a box around the question.');
        });
      });
    }, 150);
  }

  // ── Selection overlay ──────────────────────────────────────────────────────
  function showSelectionOverlay(fullDataUrl, onSelect, onCancel) {
    // A drag is in progress from here until teardown(). The 1s reconciler and
    // the 3s storage re-read both call deactivate() on a lost context, and
    // deactivate() removes this overlay - so a tick landing mid-drag ripped the
    // selection away with the mouse still down. That is the "it stops me
    // halfway through dragging" report, and it is most likely to happen right
    // after installing a new build, when an already-open Canvas tab has an
    // orphaned content script whose chrome.runtime.id is gone and so trips the
    // lost-context check every single second.
    selectionInProgress = true;
    const overlay = document.createElement('div');
    overlay.id = 'answerly-select-overlay';

    const canvas = document.createElement('canvas');
    // Backing store at DEVICE resolution so the captured screenshot — which
    // captureVisibleTab returns at devicePixelRatio — renders 1:1 instead of being
    // downscaled into a CSS-pixel canvas. That downscale is exactly what made the
    // selection preview look blurry on high-DPI screens. The CSS size stays in CSS
    // pixels and the context is scaled by dpr below, so every mouse coordinate and
    // the selection/crop math further down are completely unchanged.
    const dpr = window.devicePixelRatio || 1;
    const W = window.innerWidth, H = window.innerHeight;
    canvas.width  = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width  = W + 'px';
    canvas.style.height = H + 'px';
    overlay.appendChild(canvas);

    const hint = document.createElement('div');
    hint.id = 'answerly-select-hint';
    hint.textContent = 'Drag to select an area  •  Esc to cancel';
    overlay.appendChild(hint);

    document.body.appendChild(overlay);
    document.getElementById('answerly-ss-widget')?.classList.add('answerly-ss-inert');

    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);   // draw in CSS-pixel coordinates at device resolution
    const img = new Image();
    let startX = 0, startY = 0, curX = 0, curY = 0, mouseX = 0, mouseY = 0, selecting = false, drawn = false;
    // In-memory theme first, then the saved one, so a saved choice is never
    // drawn over with the defaults.
    let sel = selectionStyle(ssTheme);
    hint.style.borderColor = sel.hint;
    loadSelectionStyle((s) => {
      sel = s; hint.style.borderColor = s.hint;
      if (img.complete && img.naturalWidth) draw();
    });

    function drawCrosshair(x, y) {
      const size = 12, gap = 4, thick = 2;
      ctx.save();
      // White shadow for contrast on any background
      ctx.shadowColor = 'rgba(0,0,0,0.8)';
      ctx.shadowBlur  = 3;
      ctx.globalAlpha = sel.alpha;
      ctx.strokeStyle = sel.cross; // bright red by default — visible on any background
      ctx.lineWidth   = thick;
      ctx.lineCap     = 'round';
      // Horizontal arms
      ctx.beginPath(); ctx.moveTo(x - size, y); ctx.lineTo(x - gap, y); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x + gap,  y); ctx.lineTo(x + size, y); ctx.stroke();
      // Vertical arms
      ctx.beginPath(); ctx.moveTo(x, y - size); ctx.lineTo(x, y - gap); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, y + gap);  ctx.lineTo(x, y + size); ctx.stroke();
      // Center dot
      ctx.fillStyle = sel.cross;
      ctx.shadowBlur = 0;
      ctx.beginPath(); ctx.arc(x, y, 2, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    function draw() {
      ctx.clearRect(0, 0, W, H);

      // Draw full screenshot as base
      if (img.complete && img.naturalWidth) {
        ctx.drawImage(img, 0, 0, W, H);
      }

      // No dark overlay — the page stays at full brightness while selecting, so
      // the capture looks transparent rather than dimmed. The selection is shown
      // by the outline and handles below instead of by un-dimming a hole.

      if (drawn || selecting) {
        const x = Math.min(startX, curX);
        const y = Math.min(startY, curY);
        const w = Math.abs(curX - startX);
        const h = Math.abs(curY - startY);

        if (w > 2 && h > 2) {
          // Clear selection area — show screenshot at full brightness
          ctx.save();
          ctx.beginPath();
          ctx.rect(x, y, w, h);
          ctx.clip();
          ctx.clearRect(x, y, w, h);
          if (img.complete && img.naturalWidth) {
            ctx.drawImage(img, 0, 0, W, H);
          }
          ctx.restore();

          // Selection border, handles and size badge in the chosen colour
          ctx.save();
          ctx.globalAlpha = sel.alpha;
          ctx.strokeStyle = sel.box;
          ctx.lineWidth   = 2;
          ctx.strokeRect(x, y, w, h);

          // Corner handles
          const hs = 7;
          ctx.fillStyle = sel.box;
          [[x,y],[x+w,y],[x,y+h],[x+w,y+h]].forEach(([hx,hy]) => {
            ctx.fillRect(hx - hs/2, hy - hs/2, hs, hs);
          });

          // Dimension badge
          const label = `${Math.round(w)} × ${Math.round(h)}`;
          ctx.font = 'bold 11px -apple-system, sans-serif';
          const tw = ctx.measureText(label).width;
          const bx = x, by = y > 22 ? y - 22 : y + h + 4;
          ctx.fillStyle = sel.box;
          ctx.beginPath();
          // roundRect not available in Chrome <99 — draw pill manually
          if (ctx.roundRect) {
            ctx.roundRect(bx, by, tw + 12, 18, 4);
          } else {
            const r = 4, bw = tw + 12, bh = 18;
            ctx.moveTo(bx + r, by);
            ctx.lineTo(bx + bw - r, by);
            ctx.arcTo(bx + bw, by, bx + bw, by + r, r);
            ctx.lineTo(bx + bw, by + bh - r);
            ctx.arcTo(bx + bw, by + bh, bx + bw - r, by + bh, r);
            ctx.lineTo(bx + r, by + bh);
            ctx.arcTo(bx, by + bh, bx, by + bh - r, r);
            ctx.lineTo(bx, by + r);
            ctx.arcTo(bx, by, bx + r, by, r);
            ctx.closePath();
          }
          ctx.fill();
          ctx.fillStyle = ssReadableOn(sel.box);   // white vanishes on a pale box
          ctx.fillText(label, bx + 6, by + 13);
          ctx.restore();
        }
      }

      drawCrosshair(mouseX, mouseY);
    }

    img.onload = () => draw();
    img.src = fullDataUrl;

    // The press has to START on the overlay, but the release can land anywhere:
    // on the widget a layer above it, outside the window, or on a page element
    // that grabbed the pointer. Watching move/up on the overlay alone meant those
    // releases were never seen — `selecting` stayed true and the overlay hung on
    // screen until the user happened to find Escape. Both now listen on window in
    // the capture phase, so a drag always finishes wherever the button comes up.
    function onMove(e) {
      mouseX = e.clientX; mouseY = e.clientY;
      if (selecting) { curX = e.clientX; curY = e.clientY; drawn = true; }
      draw();
    }
    function onUp(e) {
      if (!selecting) return;
      selecting = false;
      curX = e.clientX; curY = e.clientY;

      const x = Math.min(startX, curX);
      const y = Math.min(startY, curY);
      const w = Math.abs(curX - startX);
      const h = Math.abs(curY - startY);

      teardown();

      // A press that barely moved used to cancel in total silence: the overlay
      // vanished, the panel looked untouched, and nothing said why. That is
      // indistinguishable from the tool being broken, so say what happened.
      if (w < 10 || h < 10) { onCancel('too-small'); return; }
      onSelect({ x, y, w, h });
    }

    overlay.addEventListener('mousedown', (e) => {
      startX = e.clientX; startY = e.clientY;
      curX = e.clientX;   curY = e.clientY;
      selecting = true; drawn = false;
      e.preventDefault();
    });

    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup',   onUp,   true);

    function escHandler(e) {
      if (e.key === 'Escape') { teardown(); onCancel('escape'); }
    }
    document.addEventListener('keydown', escHandler);

    function teardown() {
      selectionInProgress = false;
      overlay.remove();
      document.removeEventListener('keydown', escHandler);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup',   onUp,   true);
      document.getElementById('answerly-ss-widget')?.classList.remove('answerly-ss-inert');
    }
  }

  // ── Crop helper ────────────────────────────────────────────────────────────
  function cropImage(dataUrl, x, y, w, h) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        // captureVisibleTab returns image at devicePixelRatio resolution
        const dpr = window.devicePixelRatio || 1;
        // The canvas element we used for the overlay was sized to CSS pixels (innerWidth/innerHeight),
        // so the image was drawn scaled down. We need to sample from the real screenshot proportionally.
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

  // ── Show preview ───────────────────────────────────────────────────────────
  // One selection shows large, exactly as before. Two or three show side by side,
  // numbered in the order they will be read, each with its own remove button.
  function showPreview() {
    const n      = captures.length;
    const ph     = document.getElementById('answerly-ss-ph');
    const imgEl  = document.getElementById('answerly-ss-img');
    const thumbs = document.getElementById('answerly-ss-thumbs');
    ph.style.display     = n === 0 ? 'flex'  : 'none';
    imgEl.style.display  = n === 1 ? 'block' : 'none';
    thumbs.style.display = n > 1   ? 'flex'  : 'none';
    if (n === 1) imgEl.src = captures[0];
    thumbs.innerHTML = '';
    if (n > 1) {
      captures.forEach((url, i) => {
        const t = document.createElement('div');
        t.className = 'answerly-ss-thumb';
        const im = document.createElement('img');
        im.src = url; im.alt = 'Screenshot ' + (i + 1);
        const num = document.createElement('span');
        num.className = 'answerly-ss-thumb-n'; num.textContent = String(i + 1);
        const x = document.createElement('button');
        x.type = 'button'; x.className = 'answerly-ss-thumb-x'; x.dataset.i = String(i);
        x.title = 'Remove'; x.textContent = '×';
        t.append(im, num, x);
        thumbs.appendChild(t);
      });
    }
    document.getElementById('answerly-ss-resp').style.display = 'none';
    document.getElementById('answerly-ss-preview').style.display = 'flex';
    document.getElementById('answerly-ss-send').disabled = n === 0;
    renderCaptureButton();
    hideErr();
  }

  function removeCapture(i) {
    if (!(i >= 0 && i < captures.length)) return;
    captures.splice(i, 1);
    showPreview();
  }

  // "Select Area" until something is captured, then "Add another (n/3)".
  function renderCaptureButton() {
    const btn = document.getElementById('answerly-ss-capture');
    if (!btn) return;
    const n = answered ? 0 : captures.length;
    btn.title = '';
    if (n === 0) {
      btn.disabled = false;
      btn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg> Select Area';
    } else if (n < MAX_CAPTURES) {
      btn.disabled = false;
      btn.innerHTML = '+ Add another (' + n + '/' + MAX_CAPTURES + ')';
      btn.title = 'Add another screenshot of the same question';
    } else {
      btn.disabled = true;
      btn.innerHTML = 'Max ' + MAX_CAPTURES + ' screenshots';
    }
  }

  // Several full-resolution crops can outgrow the request size limit, so when
  // more than one is sent each is scaled down to a size that still reads text
  // cleanly. A single screenshot is never touched and goes up exactly as before.
  const MULTI_MAX_SIDE  = 1600;
  const MULTI_MAX_TOTAL = 7 * 1024 * 1024; // base64 characters across all images
  function downscale(dataUrl, maxSide) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        if (k >= 1) { resolve(dataUrl); return; }
        const c = document.createElement('canvas');
        c.width  = Math.max(1, Math.round(img.naturalWidth  * k));
        c.height = Math.max(1, Math.round(img.naturalHeight * k));
        const g = c.getContext('2d');
        g.imageSmoothingQuality = 'high';
        g.drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/png'));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }
  async function prepareForSend(list) {
    if (list.length < 2) return list;
    let side = MULTI_MAX_SIDE;
    let out  = await Promise.all(list.map(u => downscale(u, side)));
    while (out.reduce((a, u) => a + u.length, 0) > MULTI_MAX_TOTAL && side > 700) {
      side = Math.round(side * 0.75);
      out  = await Promise.all(list.map(u => downscale(u, side)));
    }
    return out;
  }

  // ── Markdown → HTML (safe subset) ─────────────────────────────────────────
  function renderMarkdown(text) {
    let html = text
      // Escape HTML first to prevent injection
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      // **bold**
      .replace(/\*\*([\s\S]+?)\*\*/g, '<strong style="color:var(--a-bold,#fff);opacity:var(--a-bold-op,1);font-weight:800;">$1</strong>')
      // *italic*
      .replace(/\*(.+?)\*/g, '<em>$1</em>');

    // Bullet list items (- or •): render as highlighted answer blocks
    html = html.replace(/^[-•]\s+(.+)$/gm,
      '<div style="margin:6px 0;padding:5px 10px;background:rgba(124,92,252,0.12);border-left:3px solid #7c5cfc;border-radius:4px;line-height:1.5;">$1</div>');

    // Numbered list items (1. 2. etc.)
    html = html.replace(/^\d+\.\s+(.+)$/gm,
      '<div style="margin:6px 0;padding:5px 10px;background:rgba(124,92,252,0.12);border-left:3px solid #7c5cfc;border-radius:4px;line-height:1.5;">$1</div>');

    // Double newline = paragraph gap
    html = html.replace(/\n\n/g, '<div style="height:8px"></div>');
    // Single newline = line break
    html = html.replace(/\n/g, '<br>');

    return html;
  }

  // ── Quiz identity ──────────────────────────────────────────────────────────
  // Mirrors extractTitle() in scoreReporter.js so the two sides agree on what a
  // quiz is called. Without it every Screenshot Tool solve reached the backend
  // untitled and could not be joined to the score the student later reported —
  // so a quiz Answerly did answer came back reading "not used on this quiz".
  // This script runs on every site, so off Canvas nothing matches and the field
  // is simply omitted.
  function getQuizTitle() {
    try {
      const el = document.querySelector('#quiz_title, .quiz-header h1, h1.quiz-header__title, #content h1, h1');
      const t = el ? String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
      if (t) return t;
      const crumbs = document.querySelectorAll('#breadcrumbs li a, nav[aria-label="breadcrumbs"] a');
      if (crumbs.length) {
        return String(crumbs[crumbs.length - 1].textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      }
    } catch { /* never let identity lookup break a solve */ }
    return '';
  }

  // ── Send to AI ─────────────────────────────────────────────────────────────
  async function doSend() {
    if (!captures.length || answered) return;
    const btn = document.getElementById('answerly-ss-send');
    const cap = document.getElementById('answerly-ss-capture');
    const ctx = document.getElementById('answerly-ss-ctx').value.trim();
    btn.disabled = true;
    if (cap) cap.disabled = true;
    btn.innerHTML = '<div class="answerly-ss-spinner"></div> Analyzing…';
    hideErr();

    const toSend = await prepareForSend(captures.slice());
    // A single capture sends the exact request it always has. Several go as
    // `images` only — repeating the first one as `image` too added a whole extra
    // screenshot to every request (6.4 MB instead of 4.8 MB in testing).
    const msg = toSend.length > 1
      ? { type: 'SOLVE_SCREENSHOT', images: toSend, context: ctx }
      : { type: 'SOLVE_SCREENSHOT', image: toSend[0], context: ctx };
    const qt  = getQuizTitle();
    if (qt) msg.quizTitle = qt;

    chrome.runtime.sendMessage(msg, (resp) => {
      btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"/></svg> Send`;

      if (!resp || resp.error) {
        btn.disabled = false;
        renderCaptureButton();
        showErr(resp?.error || 'AI request failed.');
        return;
      }

      answered = true;
      btn.disabled = true;     // re-sending the same set would spend another solve
      renderCaptureButton();   // back to "Select Area" for the next question
      document.getElementById('answerly-ss-preview').style.display = 'none';
      document.getElementById('answerly-ss-resp-text').innerHTML = renderMarkdown(resp.response);
      document.getElementById('answerly-ss-resp').style.display = 'block';
    });
  }

  function showErr(m) { const e = document.getElementById('answerly-ss-err'); e.textContent = m; e.style.display = 'block'; }
  function hideErr()  { const e = document.getElementById('answerly-ss-err'); if(e) e.style.display = 'none'; }

  // ── Activate / Deactivate ──────────────────────────────────────────────────
  // Desired state, mirrored from storage. The keeper below uses these to put the
  // widget back if anything (Canvas re-rendering, a late script, a DOM reset)
  // removes it — previously nothing did, so it stayed gone until a manual toggle.
  // ── Desired state ──────────────────────────────────────────────────────────
  // `toolActive` / `stealthOn` are ONLY ever written from a successful storage
  // read. Everything else (messages, the X button) writes storage and lets the
  // reconciler below follow. Earlier versions let an internal flag get stuck
  // false, which stopped the recovery loop and left the widget gone until the
  // user toggled the popup — the bug that kept coming back.
  let toolActive = false;
  let stealthOn  = false;
  let keeperObs  = null;

  function activate()   { toolActive = true;  reconcile(); }
  function deactivate() {
    toolActive = false;
    document.getElementById('answerly-ss-widget')?.remove();
    document.getElementById('answerly-select-overlay')?.remove();
    widgetEl = null; captures = []; answered = false;
  }

  function applyStealthState(hidden) {
    stealthOn = !!hidden;
    document.getElementById('answerly-ss-widget')?.classList.toggle('answerly-stealth-hidden', stealthOn);
  }

  // ── Reconciler — makes the DOM match the desired state, every second ────────
  // Deliberately has NO start/stop: the timer runs for the life of the page, so
  // there is no state in which recovery is switched off. If the tool is on and
  // the widget is missing (Canvas re-rendered, a script removed it, injection
  // raced the page), it comes straight back.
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

  function reconcile() {
    if (!document.body) return;
    // Never pull the rug out from under an in-progress drag. A genuinely dead
    // context is still torn down - just on the next tick, once the selection
    // has finished - so recovery is delayed by at most a second and never
    // cancels the capture the student is halfway through making.
    if (selectionInProgress) return;
    if (answerlyContextLost()) { showAnswerlyReloadNotice(); deactivate(); return; }
    if (toolActive) {
      if (!document.getElementById('answerly-ss-widget')) buildWidget();
      document.getElementById('answerly-ss-widget')
        ?.classList.toggle('answerly-stealth-hidden', stealthOn);
    } else if (document.getElementById('answerly-ss-widget')) {
      document.getElementById('answerly-ss-widget').remove();
      widgetEl = null;
    }
    // React instantly to Canvas swapping page content, too.
    if (!keeperObs) {
      keeperObs = new MutationObserver(() => {
        if (toolActive && !document.getElementById('answerly-ss-widget')) reconcile();
      });
      keeperObs.observe(document.body, { childList: true });
    }
  }
  setInterval(reconcile, 1000);
  // Keep the background worker awake while the tool is on, so a capture or send
  // after a quiet period is never dropped waking it up.
  setInterval(() => {
    if (!toolActive) return;
    try { chrome.runtime.sendMessage({ type: 'PING' }, () => void chrome.runtime.lastError); } catch {}
  }, 20000);
  // Independently re-read storage on a slower beat, so even a wrong internal
  // state cannot persist: storage always wins within a couple of seconds.
  setInterval(() => syncFromStorage(), 3000);

  // ── Messages ───────────────────────────────────────────────────────────────
  // Storage is the single source of truth — re-read it rather than trusting that
  // a message arrived. This is what keeps the widget alive across Canvas's
  // one-question-per-page "Next" navigations.
  function syncFromStorage() {
    // Same rule as the reconciler: a drag in progress is never interrupted.
    if (selectionInProgress) return;
    // Permanently invalidated context (extension reloaded/updated): the runtime
    // ID is gone and will never come back. Tear the widget down so it doesn't
    // linger forever with a stale reconciler.
    if (answerlyContextLost()) { showAnswerlyReloadNotice(); deactivate(); return; }

    chrome.storage.local.get(['answerlyScreenshotActive', 'answerlyScreenshotStealthActive'], (s) => {
      // A transient service-worker restart returns lastError but the context is
      // still alive (chrome.runtime.id is set). Don't tear down in that case —
      // the next 3-second tick will succeed once the worker wakes.
      if (chrome.runtime.lastError || !s || typeof s !== 'object') return;
      // Storage is authoritative in BOTH directions; the reconciler applies it.
      toolActive = !!s.answerlyScreenshotActive;
      // Stealth only counts while the tool itself is on.
      stealthOn  = toolActive && !!s.answerlyScreenshotStealthActive;
      reconcile();
    });
  }

  // The widget needs document.body. If this script is injected before the body
  // exists (background injection can beat document_idle), wait for it instead of
  // silently doing nothing — that produced "nothing appears until I re-toggle".
  function bootWhenReady() {
    if (document.body) { syncFromStorage(); return; }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => syncFromStorage(), { once: true });
    } else {
      setTimeout(bootWhenReady, 50);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'ANSWERLY_SYNC')       syncFromStorage();
    if (msg.type === 'SCREENSHOT_TOOL_ON')  activate();
    if (msg.type === 'SCREENSHOT_TOOL_OFF') deactivate();
    if (msg.type === 'SS_STEALTH_ON')  applyStealthState(true);
    if (msg.type === 'SS_STEALTH_OFF') applyStealthState(false);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const act = changes.answerlyScreenshotActive;
    // An explicit switch-off is the ONLY passive path allowed to remove the
    // widget — and only when the value genuinely transitioned to false.
    if (act && act.newValue === false) { deactivate(); return; }
    if (act !== undefined || changes.answerlyScreenshotStealthActive !== undefined) {
      syncFromStorage();
    }
    // Live re-theme while the widget is open, same as the quiz cards do.
    if (Object.keys(changes).some(k => k.indexOf('answerlyTheme') === 0)) loadSsTheme();
  });

  bootWhenReady();

})();
} // end guard
