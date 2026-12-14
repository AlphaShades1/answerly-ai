// ── Answerly AI — New Quizzes (Canvas Quizzes.LTI) Content Script ─────────────
// Handles quiz-lti-iad-prod.instructure.com iframes embedded in Canvas pages.
//
// Architecture note:
//   This script is injected via manifest.json content_scripts (all_frames: true)
//   so it auto-runs inside the quiz-lti iframe. Because chrome.tabs.sendMessage
//   targets the main frame by default, this script uses chrome.storage.onChanged
//   to receive popup state changes instead of runtime messages.

// Runs in ANY frame, and decides what to do from the MARKUP it finds — not from
// which frame it is in.
//
// This used to bail out whenever it was in the main frame, on the assumption that
// New Quizzes always lived in the quiz-lti iframe and quizSolver.js always owned
// the main document. Instructure broke that assumption: "New Quizzes Canvas
// Native Integration" moves New Quizzes OUT of the iframe and renders it directly
// in the main Canvas page. It was switched on by default for everyone on
// 2026-07-01 and is enforced on 2026-08-15. Once an institution flipped over,
// this file refused to run on the only page that now contains New Quizzes, so
// nothing worked at all — while quizSolver.js sat on the same page hunting for
// Classic Quizzes markup that is no longer there.
//
// The old frame check did solve a real problem: with both engines live on one
// document, each one's DOM writes re-triggered the other's observer and the page
// ground to a halt. That is now handled by ownership instead — this engine only
// acts when New Quizzes markup is actually present (isNQPage()), and
// quizSolver.js stands down on exactly that condition.
if (window.__answerlyNQSolverLoaded) { /* already running — guard against double injection */ }
else {
window.__answerlyNQSolverLoaded = true;

(function () {
  'use strict';

  let solverActive            = false;
  let stealthHidden           = false;
  let screenshotStealthActive = false;
  let observer                = null;
  let currentCode             = null;
  // True once a real state read has landed, so a later blank read can be told
  // apart from a genuine "user turned everything off". Mirrors quizSolver.js.
  let stateReady              = false;
  const INJECTED    = 'answerly-nq-injected';

  // ── Stealth solve keybind (customizable) ─────────────────────────────────────
  // Mirrors quizSolver.js so the shortcut works on New Quizzes too. quizSolver's
  // handler looks up the question with Classic selectors that do not exist here,
  // so on a native New Quiz its keybind found nothing. This one keys off the New
  // Quizzes wrapper instead, and only acts on a New Quizzes page so the two
  // handlers never both fire for one press. Same as Classic: only in Quiz Stealth
  // (the invisible ? button), never a bare modifier, never while typing, and it
  // clears the done/opened marks so the key always forces a fresh (billed) solve.
  let stealthKeybind = { enabled: false, key: '' };
  let keybindMouseX  = -1, keybindMouseY = -1;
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
    if (!stealthHidden) return;                 // only in Quiz Stealth
    if (!isNQPage()) return;                     // Classic pages are quizSolver's job
    if (KEYBIND_BLOCKED.includes(stealthKeybind.key)) return;
    if (e.repeat) return;
    if (e.metaKey || (e.ctrlKey && !e.altKey) || (e.altKey && !e.ctrlKey)) return;
    const want = stealthKeybind.key;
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
      qEl = el && el.closest('[data-automation="sdk-item-wrapper"]');
      // Mirrors quizSolver.js: the cursor is often level with a question but not
      // over it, and elementFromPoint then finds nothing.
      if (!qEl) {
        qEl = findNQQuestions().find(q => {
          const r = q.getBoundingClientRect();
          return keybindMouseY >= r.top && keybindMouseY <= r.bottom;
        }) || null;
      }
    }
    if (!qEl) {
      if (keybindMouseX >= 0) return;            // mouse moved but not over a question
      const qs = findNQQuestions();
      if (qs.length !== 1) return;               // only the one-question-per-page case
      qEl = qs[0];
    }
    const trigger = qEl.querySelector(`.answerly-nq-btn.${INJECTED}:not(.answerly-nq-cam-btn)`);
    if (trigger) {
      e.preventDefault();
      delete trigger.dataset.done;               // force a fresh solve, so usage still counts
      delete trigger.dataset.opened;
      qEl.querySelectorAll('.answerly-nq-card').forEach(c => { delete c.dataset.loaded; });
      // Same fix as quizSolver.js, and for the same reason: a figure question
      // is declined by the ? button, and in quiz stealth the notice explaining
      // why is deliberately not drawn - so the key billed a skip and put
      // nothing on screen, which reads as a dead keybind. Take the picture
      // instead. Audio keeps the honest decline; no screenshot helps you hear.
      const kbText = nqStemOrFallback(qEl, extractNQData(qEl).questionText);
      if (nqNeedsScreenshotFor(qEl, kbText) && !nqNeedsHearing(qEl, kbText)) {
        const kbCam = qEl.querySelector('.answerly-nq-cam-btn');
        if (kbCam) {
          if (!kbCam.dataset.busy) { delete kbCam.dataset.opened; kbCam.click(); }
          return;
        }
        // No camera button because screenshot stealth is off - drive the same
        // capture flow directly, locking the ? button in its place.
        if (!trigger.dataset.busy) {
          trigger.dataset.busy = 'true';
          doCameraCapture(trigger, qEl, kbText);
        }
        return;
      }
      trigger.click();
    }
  }, true);

  // ── Stealth screenshot keybind ──────────────────────────────────────────────
  // Mirrors quizSolver.js. New Quizzes needs its own copy for the same reason
  // the solve keybind does: the Classic handler's question selectors match
  // nothing in New Quizzes markup, so a shared implementation would find no
  // question and silently do nothing on a native New Quiz.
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
    if (!screenshotStealthActive) return;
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
      qEl = el && el.closest('[data-automation="sdk-item-wrapper"]');
      // Mirrors quizSolver.js: the cursor is often level with a question but not
      // over it, and elementFromPoint then finds nothing.
      if (!qEl) {
        qEl = findNQQuestions().find(q => {
          const r = q.getBoundingClientRect();
          return keybindMouseY >= r.top && keybindMouseY <= r.bottom;
        }) || null;
      }
    }
    if (!qEl) {
      if (keybindMouseX >= 0) return;
      const qs = findNQQuestions();
      if (qs.length !== 1) return;
      qEl = qs[0];
    }
    const cam = qEl.querySelector('.answerly-nq-cam-btn');
    if (cam) {
      e.preventDefault();
      if (cam.dataset.busy === 'true') return;   // a capture is already running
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

  // ── Maths recovery ──────────────────────────────────────────────────────────
  // Equations are rendered as pictures, not text: Canvas emits
  // <img class="equation_image" data-equation-content="\log_2 16 = x">, MathJax
  // keeps the TeX in an <annotation>. innerText sees neither, so a question read
  // as "Solve for x:" with the equation silently dropped — and the model was
  // asked to answer something it could not see. Mirrors quizSolver.js.
  function nqEquationLatex(img) {
    return (img.getAttribute('data-equation-content') ||
            img.getAttribute('title') ||
            img.getAttribute('alt') || '').replace(/^\s*LaTeX:\s*/i, '').trim();
  }

  function nqIsEquationImage(img) {
    return (img.classList && img.classList.contains('equation_image')) ||
           img.hasAttribute('data-equation-content') ||
           /^\s*LaTeX:/i.test(img.getAttribute('alt') || '');
  }

  /** innerText plus any equations it dropped, appended in document order. */
  // A plain HTML superscript is an exponent innerText glues to its base:
  // 2<sup>10</sup> reads back as "210", and 5 × 10<sup>8</sup> becomes
  // "5 × 108". Ordinals must survive untouched, so 1<sup>st</sup> stays "1st".
  // Subscripts are deliberately left alone — "H2O" is how it is written.
  const NQ_ORDINAL_SUP_RE = /^(st|nd|rd|th)$/i;

  // MathML flattened to one line, keeping the structure innerText discards.
  // Mirrors linearizeMath() in quizSolver.js: a fraction is POSITION, and
  // innerText runs the numerator straight into the denominator, so answer
  // choices that differ only below the bar arrive as near-identical strings.
  // nqStemText() serves both stems and option labels, so fixing it here covers
  // both.
  function nqLinearizeMath(node) {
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

  function nqStemText(stemContent) {
    if (!stemContent) return '';
    // innerText is empty on a node that is not being rendered, which is what
    // nqStemWithoutSelectOptions() passes in, so fall back to textContent.
    let base;
    const needsRebuild = stemContent.querySelectorAll
      ? stemContent.querySelectorAll('math, sup, pre, br, ruby').length : 0;
    if (needsRebuild) {
      // Rebuild on a clone so the live page is never touched.
      try {
        const clone = stemContent.cloneNode(true);
        // Math first: a <sup> inside a <math> goes with it, so it is never
        // rewritten twice.
        clone.querySelectorAll('math').forEach(m => {
          const lin = nqLinearizeMath(m);
          m.replaceWith(document.createTextNode(lin ? ' ' + lin + ' ' : ' '));
        });
        clone.querySelectorAll('sup').forEach(s => {
          const t = (s.textContent || '').trim();
          if (!t || NQ_ORDINAL_SUP_RE.test(t)) return;
          s.replaceWith(document.createTextNode('^(' + t + ')'));
        });
        // Last, so a <sup> inside a <pre> is already rewritten by now.
        protectLayout(clone);
        base = restoreLayout((clone.textContent || '').replace(/\s+/g, ' '));
      } catch {
        base = (stemContent.innerText || stemContent.textContent || '').trim();
      }
    } else {
      base = (stemContent.innerText || stemContent.textContent || '').trim();
    }
    const eqs = [];
    stemContent.querySelectorAll('img').forEach(img => {
      if (!nqIsEquationImage(img)) return;
      const tex = nqEquationLatex(img);
      if (tex) eqs.push(tex);
    });
    stemContent.querySelectorAll('annotation[encoding="application/x-tex"]').forEach(a => {
      const tex = (a.textContent || '').trim();
      if (tex) eqs.push(tex);
    });
    const uniq = eqs.filter((t, i, arr) => arr.indexOf(t) === i);
    return uniq.length ? (base ? base + '\n' : '') + uniq.join('\n') : base;
  }

  /**
   * The stem, with each inline <select> reduced to a numbered blank.
   *
   * A dropdown renders its whole option list as text, so the stem reached the
   * model as "Glycolysis occurs in the [ Select ] cytoplasm nucleus
   * mitochondrion and yields [ Select ] ATP NADH water" — every candidate as
   * prose, with the first of each list reading like the answer. Mirrors
   * stemWithoutSelectOptions() in quizSolver.js; the two engines share no
   * module, so this pair has to be kept in step.
   *
   * Each row still carries its own option list, which is where the model is
   * actually asked to choose. Returns null when the stem holds no select, so
   * every other question type keeps its existing text byte for byte.
   *
   * The clone is not rendered, so its text comes from textContent and any
   * screen-reader-only label on a select is included. That is accepted: those
   * labels name the blank they belong to, which helps rather than misleads,
   * and it only ever applies to stems that contain a dropdown.
   */
  function nqStemWithoutSelectOptions(stemContent) {
    if (!stemContent || !stemContent.querySelector || !stemContent.querySelector('select')) return null;
    try {
      const clone = stemContent.cloneNode(true);
      clone.querySelectorAll('select').forEach((sel, i) => {
        sel.replaceWith(document.createTextNode(` [blank ${i + 1}] `));
      });
      // Never inserted into the page: attaching it would trip the MutationObserver
      // into a re-injection pass on every extract.
      const out = nqStemText(clone);
      return out && out.trim() ? out : null;
    } catch { return null; }
  }

  // Every MathML tag nqLinearizeMath() can actually write out, plus the
  // wrappers that carry no meaning. Anything else inside a <math> falls
  // through its default branch, which joins children with spaces and destroys
  // the notation (a 2x2 matrix becomes "1 2 3 4").
  //
  // This list used to name math, mfrac, msup, msub, msqrt, mroot and sup as
  // lossy - every one of which nqLinearizeMath() and nqStemText() rewrite into
  // readable text. The comment above it said the pair with quizSolver.js "must
  // be kept in step"; it was not, so New Quizzes kept sending readable
  // questions to the camera for a day after Classic stopped. Mirrors
  // MATH_LINEARIZED in quizSolver.js - change both.
  const NQ_MATH_LINEARIZED = new Set([
    'math', 'semantics', 'annotation', 'annotation-xml',
    'mrow', 'mi', 'mn', 'mo', 'mtext', 'mspace',
    'mstyle', 'mpadded', 'mphantom',
    'mfrac', 'msup', 'msub', 'msqrt', 'mroot',
  ]);
  // A fraction drawn with CSS boxes has no structure to read back.
  const NQ_LOSSY_MATH_SEL = '.frac, .fraction';

  /**
   * True when this question is maths whose notation did NOT survive extraction.
   *
   * nqStemText() recovers LaTeX from Canvas equation images and MathJax
   * annotation nodes, and where it fires the model sees the real expression. A
   * quiz written with bare MathML, or with unicode italics and <sup>, leaves it
   * nothing to recover: innerText renders 6/(x^3+x^2-2x) as "6 x 3 + x 2 - 2 x",
   * losing the fraction and the exponents. The model then answers a different
   * question and is confidently wrong — a Classic partial-fractions quiz scored
   * 0/2 exactly this way before the same guard was added there.
   */
  // ── Image-dependent questions ──────────────────────────────────────────────
  // A question whose answer lives in a picture cannot be solved from its text.
  // Sending it anyway does not fail loudly: the model just picks an option, which
  // looks exactly like a normal answer and is right about a quarter of the time.
  // quizSolver.js has refused these for a long time; this engine did not, so on
  // New Quizzes every diagram question was answered blind — including in stealth,
  // where the wrong option was auto-selected with nothing shown to the student.
  const NQ_NEEDS_SCREENSHOT_RE = /refer to|see (the |figure|diagram|image|graph|chart|table|packet|trace|capture|exhibit)|based on (the |figure|diagram|image|above)|shown (in|below|above)|in the (figure|diagram|image|graph|chart|table|packet|capture)/i;

  function nqStemEl(qEl) {
    const stemContainer = qEl.querySelector('div[tabindex="-1"]');
    return (stemContainer
      ? stemContainer.querySelector('.user_content.enhanced')
      : qEl.querySelector('.user_content.enhanced')) || qEl;
  }

  // An icon, a bullet or a spacer is not a picture the question depends on.
  // nqQuestionHasImage() treated any <img> as reason to send the student to the
  // camera, which is a second way an ordinary multiple-choice question could
  // be told it needed a screenshot.
  //
  // Only images KNOWN to be small are skipped. Canvas adds loading="lazy", so
  // anything below the fold reports naturalWidth 0 until it scrolls in - an
  // unknown size must count as a real picture or every lazy image would be
  // ignored.
  function nqImageIsDecorative(img) {
    try {
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (!w && !h) return false;            // size unknown: assume it matters
      return w > 0 && h > 0 && w <= 24 && h <= 24;
    } catch { return false; }
  }

  function nqQuestionHasImage(qEl) {
    const stemContent = nqStemEl(qEl);
    if (!stemContent) return false;
    return [...stemContent.querySelectorAll('img')].some(img => {
      const src = img.getAttribute('src');
      if (src === '') return false;
      if (nqImageIsDecorative(img)) return false;
      // An EQUATION image whose LaTeX came back is readable — treating it as an
      // opaque picture would skip every maths question and hand the student a
      // blank paper. One with no recoverable LaTeX is as opaque as a photo.
      if (nqIsEquationImage(img)) return !nqEquationLatex(img);
      return true;
    });
  }

  // A choice whose label is a picture extracts as the empty string, so the
  // options loop drops it (`if (labelText && …)`) and the model picks from a
  // list missing the options the question is about. Mirrors
  // choicesHaveUnreadableImage() in quizSolver.js; only a choice with NO text
  // counts, since one carrying both a picture and a label still gives the model
  // something real to match on.
  function nqChoiceHost(input) {
    const host = input.closest('label') || input.parentElement;
    if (!host) return null;
    // Not choice-scoped — it holds the whole list, so an image inside could
    // belong to any option. Mirrors rawNQLabelText()'s single-input guard.
    if (host.querySelectorAll('input[type="radio"], input[type="checkbox"]').length > 1) return null;
    return host;
  }

  function nqChoiceImageUnreadable(hostEl) {
    const imgs = [...hostEl.querySelectorAll('img')]
      .filter(img => img.getAttribute('src') !== '');
    if (!imgs.length) return false;
    // Readable only if EVERY image is an equation whose LaTeX actually came back.
    return !imgs.every(img => nqIsEquationImage(img) && nqEquationLatex(img));
  }

  function nqChoicesHaveUnreadableImage(qEl) {
    try {
      const radios     = [...qEl.querySelectorAll('input[type="radio"]')];
      const checkboxes = [...qEl.querySelectorAll('input[type="checkbox"]')];
      const inputs     = radios.length ? radios : checkboxes;
      return inputs.some(input => {
        if ((getNQLabelText(input, qEl) || '').trim()) return false;
        const host = nqChoiceHost(input);
        return host ? nqChoiceImageUnreadable(host) : false;
      });
    } catch { return false; }   // never let detection break solving
  }

  // The single gate, mirroring quizSolver.js's needsScreenshotFor().
  // A question you have to LISTEN to. Mirrors quizSolver.js: the model cannot
  // hear, and unlike a picture question there is no tool to fall back on, so
  // declining is the only honest answer. Measured across real graded attempts,
  // these scored 50.0% of 22 — chance on a binary choice. Narrow on purpose:
  // it matches instructions to listen, not the subject of sound.
  const NQ_NEEDS_HEARING_RE = /\b(?:click|press|hit|select)\s+(?:on\s+)?(?:the\s+)?play\b|\bplay button\b|\blisten (?:to the|again)\b|\bwhat you (?:hear|heard)\b|\byou (?:will )?hear\b/i;

  function nqNeedsHearing(qEl, questionText) {
    try {
      if (qEl && qEl.querySelector('audio, [class*="audio-player"], [data-testid*="audio"]')) return true;
    } catch (e) { /* detached node */ }
    return NQ_NEEDS_HEARING_RE.test(questionText || '');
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
  const NQ_REFERS_FORWARD_RE = /\b(?:below|following|that follows|beneath|underneath)\b/i;

  function nqStemHasMedia(qEl) {
    try {
      const t = nqStemEl(qEl) || qEl;
      if (t.querySelector('svg, canvas, video, audio, object, embed, picture, iframe')) return true;
      return [...t.querySelectorAll('img')].some(
        img => img.getAttribute('src') !== '' && !nqImageIsDecorative(img));
    } catch { return true; }
  }

  function nqPhraseNeedsScreenshot(qEl, questionText) {
    const text = questionText || '';
    if (!NQ_NEEDS_SCREENSHOT_RE.test(text)) return false;
    if (!NQ_REFERS_FORWARD_RE.test(text)) return true;
    return nqStemHasMedia(qEl);
  }

  function nqNeedsScreenshotFor(qEl, questionText) {
    return nqQuestionHasImage(qEl)
        || nqChoicesHaveUnreadableImage(qEl)
        || nqPhraseNeedsScreenshot(qEl, questionText)
        || nqMathIsLossy(qEl);
  }

  // Same hole as Classic: a stem that is nothing but a picture extracts as the
  // empty string, and returning early on it stripped the question of every
  // button — including the camera button the screenshot keybind looks for.
  // Native New Quizzes carries no question-type label either, so there was no
  // second signal to fall back on. See quizSolver.js for the long version.
  const NQ_IMAGE_ONLY_STEM = 'See the image for this question.';

  // Same breadth as Classic, and for the same reason — see quizSolver.js. New
  // Quizzes needs it more, not less: its matching and dropdown controls are
  // ARIA comboboxes rather than <select>, its essay box is an editor iframe,
  // and categorization / ordering / hot spot expose no classic control at all
  // (ordering is driven through its own accessible menu — see nqMoveUp).
  // A shared stimulus cannot reach here: it lives outside sdk-item-wrapper, so
  // findNQQuestions() never returns it.
  const NQ_ANSWERABLE_SEL = [
    'select', 'textarea', '[contenteditable="true"]',
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"])',
    '[role="combobox"]', '[role="listbox"]', '[role="radio"]',
    '[role="checkbox"]', '[role="textbox"]',
    '[draggable="true"]', 'iframe'
  ].join(', ');

  const NQ_STEM_MEDIA_SEL = 'img, svg, canvas, video, audio, object, embed, picture, math, iframe';

  function nqStemOrFallback(qEl, questionText) {
    if (questionText && questionText.trim()) return questionText;
    try {
      if (nqStemEl(qEl).querySelector(NQ_STEM_MEDIA_SEL)) return NQ_IMAGE_ONLY_STEM;
      return qEl.querySelector(NQ_ANSWERABLE_SEL) ? NQ_IMAGE_ONLY_STEM : '';
    } catch { return ''; }
  }

  // A fraction drawn with CSS boxes decides on its own, like unhandled MathML:
  // it flattens to "39" for three-ninths and there is no structure to read it
  // back from, whatever else the question contains. It used to need a maths
  // symbol elsewhere in the text to corroborate it, which a bare "Simplify
  // 3/9" does not have - so it was never flagged at all.
  //
  // Checked rather than trusted, because `.frac` is a class name and could in
  // principle belong to something else: the element has to be short and
  // contain a digit, which a real fraction always is and prose is not.
  function nqLooksLikeCssFraction(el) {
    try {
      const node = el.querySelector('.frac, .fraction');
      if (!node) return false;
      const t = String(node.textContent || '').replace(/\s+/g, '');
      return t.length > 0 && t.length <= 20 && /\d/.test(t);
    } catch { return false; }
  }

  function nqMathIsLossy(qEl) {
    try {
      const stemContainer = qEl.querySelector('div[tabindex="-1"]');
      const stemContent   = (stemContainer
        ? stemContainer.querySelector('.user_content.enhanced')
        : qEl.querySelector('.user_content.enhanced')) || qEl;
      // If any LaTeX was recoverable, the model sees the true expression.
      const hasTex =
        [...stemContent.querySelectorAll('img')].some(img => nqIsEquationImage(img) && nqEquationLatex(img)) ||
        [...stemContent.querySelectorAll('annotation[encoding="application/x-tex"]')]
          .some(a => (a.textContent || '').trim());
      if (hasTex) return false;
      // Markup nqLinearizeMath() cannot write out settles it by itself -
      // see mathIsLossy() in quizSolver.js for why the symbol test must not
      // gate this.
      let unhandled = false;
      try {
        unhandled = [...stemContent.querySelectorAll('math *')]
          .some(n => !NQ_MATH_LINEARIZED.has((n.tagName || '').toLowerCase()));
      } catch {}
      if (unhandled) return true;
      if (nqLooksLikeCssFraction(stemContent)) return true;
      // Nothing structural left to lose - see mathIsLossy() in quizSolver.js.
      return false;
    } catch { return false; }   // never let detection break solving
  }

  // A sleeping MV3 service worker rejects the first message with "Could not
  // establish connection / Receiving end does not exist". That request never
  // reached the backend, so retrying is safe and cannot double-bill. Without it
  // the first solve after an idle period silently did nothing.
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
    const qEls = findNQQuestions();
    const sig  = qEls.length + ':' + qEls.map(q => (q.textContent || '').length).join(',');
    if (sig === quizDigestSig && quizDigestCache.at) return quizDigestCache.text;
    quizDigestSig = sig;
    let grew = false;
    for (const qEl of qEls) {
      let d;
      try { d = extractNQData(qEl); } catch { continue; }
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
    if (!(isNQPage())) return;
    // Questions can render late, so keep looking for ~20s, then stop for good.
    if (++notesNudgeTries > 10) { notesNudgeState = 'done'; return; }
    try { getRelatedQuestions(); } catch {}
    const texts = [getQuizTitle(), ...[...quizDigestSeen.values()].map(e => e.q)];
    try { texts.push(getNQQuizContext()); } catch {}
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
    // send waits on it. A quiz with no figure resolves to an empty array with
    // no network call and is sent exactly as before.
    if (msg && msg.type === 'SOLVE_QUESTION' && !('stimulusImages' in msg)) {
      msg.stimulusImages = [];            // claim the slot so a retry skips this
      getNQStimulusImages().then((imgs) => {
        if (imgs && imgs.length) msg.stimulusImages = imgs;
        dispatchSolve(msg, cb, attempt);
      });
      return;
    }
    dispatchSolve(msg, cb, attempt);
  }

  function dispatchSolve(msg, cb, attempt) {
    attempt = attempt || 1;
    // Attach the quiz's own description / shared stimulus on the FIRST send only
    // (retries reuse the same msg object, which already carries it). Purely
    // additive: with nothing to attach the request is unchanged.
    if (msg && (msg.type === 'SOLVE_QUESTION' || msg.type === 'SOLVE_MATCHING' || msg.type === 'SOLVE_ORDERING') &&
        !('quizContext' in msg)) {
      let qc = '';
      try { qc = getNQQuizContext(); } catch {}
      if (qc) msg.quizContext = qc;
    }
    // Cross-question context: the rest of the quiz, for consistency between
    // questions. Only for text solves; nothing is attached on a one-question page.
    if (msg && (msg.type === 'SOLVE_QUESTION' || msg.type === 'SOLVE_MATCHING' || msg.type === 'SOLVE_ORDERING') &&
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
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        const err = chrome.runtime.lastError;
        const undelivered = err && /could not establish connection|receiving end does not exist/i
          .test(err.message || '');
        if (undelivered && attempt < 4) {
          setTimeout(() => sendSolve(msg, cb, attempt + 1), 300 * attempt);
          return;
        }
        cb(resp);
      });
    } catch {
      cb(undefined);
    }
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
    if (document.getElementById('answerly-nq-styles')) return;
    const s = document.createElement('style');
    s.id = 'answerly-nq-styles';
    s.textContent = `
      .answerly-nq-btn {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        width: 26px !important;
        height: 26px !important;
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
        z-index: 9999 !important;
        line-height: 1 !important;
      }
      .answerly-nq-btn:hover {
        transform: scale(1.12) !important;
        box-shadow: 0 3px 14px rgba(124,92,252,.75) !important;
      }
      .answerly-nq-btn:active { transform: scale(0.95) !important; }
      .answerly-nq-btn.answerly-invisible {
        opacity: 0 !important;
        box-shadow: none !important;
        background: transparent !important;
        pointer-events: all !important;
      }
      .answerly-nq-btn.answerly-invisible:hover {
        opacity: 0 !important;
        transform: none !important;
        box-shadow: none !important;
      }
      /* Ensure the header row never blocks button clicks */
      [data-automation="sdk-position-box-text"],
      [data-automation="sdk-interaction-type-name-div"] {
        pointer-events: none !important;
      }

      .answerly-nq-card {
        margin: 12px 0 !important;
        background: #1a1a2e !important;
        border: 1px solid #3a3a5c !important;
        border-radius: 10px !important;
        padding: 14px 16px !important;
        font-size: 13px !important;
        line-height: 1.55 !important;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif !important;
        animation: answerly-nq-in .2s ease !important;
        box-sizing: border-box !important;
      }
      @keyframes answerly-nq-in {
        from { opacity: 0; transform: translateY(-4px); }
        to   { opacity: 1; transform: translateY(0); }
      }

      .answerly-nq-badge {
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

      .answerly-nq-hint-row {
        color: #c0c0d8 !important;
        margin-bottom: 10px !important;
        font-size: 13px !important;
      }
      .answerly-nq-hint-lbl {
        color: #fff !important;
        font-weight: 700 !important;
        margin-right: 4px !important;
      }

      .answerly-nq-reveal {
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
      .answerly-nq-reveal:hover {
        background: rgba(124,92,252,.15) !important;
        border-color: var(--answerly-btn,#7c5cfc) !important;
        color: var(--answerly-btn,#fff) !important;
      }

      .answerly-nq-answer-row {
        margin-top: 10px !important;
        padding: 10px 14px !important;
        background: #0f0f1e !important;
        border: 1px solid #7c5cfc !important;
        border-radius: 8px !important;
        animation: answerly-nq-in .15s ease !important;
      }
      .answerly-nq-answer-lbl {
        font-size: 10px !important;
        font-weight: 700 !important;
        letter-spacing: .8px !important;
        color: #7c5cfc !important;
        text-transform: uppercase !important;
        display: block !important;
        margin-bottom: 4px !important;
      }
      .answerly-nq-answer-text {
        color: #ffffff !important;
        font-weight: 800 !important;
        font-size: 14px !important;
        line-height: 1.4 !important;
      }

      .answerly-nq-loading {
        color: var(--answerly-btn,#a090f0) !important;
        font-size: 12px !important;
        font-style: italic !important;
        display: flex !important;
        align-items: center !important;
        gap: 7px !important;
      }
      .answerly-nq-spinner {
        width: 12px !important;
        height: 12px !important;
        border: 2px solid var(--answerly-border,#3a3a5c) !important;
        border-top-color: var(--answerly-btn,#7c5cfc) !important;
        border-radius: 50% !important;
        animation: answerly-nq-spin .65s linear infinite !important;
        flex-shrink: 0 !important;
      }
      @keyframes answerly-nq-spin { to { transform: rotate(360deg); } }
      .answerly-nq-error { color: #f05454 !important; font-size: 12px !important; }

      .answerly-nq-cam-tooltip {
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
      #answerly-nq-stealth-overlay {
        position: fixed; top:0; left:0; width:100vw; height:100vh;
        z-index: 2147483646; cursor: none; user-select:none; -webkit-user-select:none;
      }
      #answerly-nq-stealth-overlay canvas { position:absolute; top:0; left:0; display:block; }
      #answerly-nq-stealth-hint {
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
  function findNQQuestions() {
    if (!isNQPage()) return [];
    return Array.from(document.querySelectorAll('[data-automation="sdk-item-wrapper"]'));
  }

  // Does THIS document contain New Quizzes? Checked live, never cached: with
  // native integration the page is a React app, so the markup appears after this
  // script has already loaded, and a one-shot check at startup would always miss.
  // This is also the ownership handshake with quizSolver.js, which stands down
  // whenever this returns true — exactly one engine ever touches a given page.
  function isNQPage() {
    return !!document.querySelector('[data-automation="sdk-item-wrapper"]');
  }

  // ── Quiz-level context ─────────────────────────────────────────────────────
  // The New Quizzes counterpart of quizSolver.js's extractQuizContext(). Without
  // it, a New Quizzes "identify the adverb" / "based on the passage" quiz sends
  // every question stripped of the instruction that says what is being asked.
  //
  // Deliberately keys off ONE fact we already rely on everywhere else: questions
  // live inside [data-automation="sdk-item-wrapper"]. So a Canvas content block
  // that is NOT inside a wrapper is, by construction, not a question — it is the
  // quiz description or a shared stimulus. No guessed class names, and if the
  // page has no such block nothing is attached and the request is byte-for-byte
  // what it was before. Failing to find context must never mean sending junk.
  const NQ_ADMIN = /time limit|attempts? allowed|this quiz was locked|once you (submit|start|begin)|you have \d+\s*(minute|hour|second)|no calculator|academic (integrity|honesty|dishonesty)|honor (code|pledge)|do not (refresh|close|navigate)|points? (possible|each)|due (date|at)|multiple attempts|save (your )?answers?\s+(often|frequently|periodically|regularly|as you go|before|after)|proctor/i;
  const NQ_CLAUSE = /((?:(?<=[.;!?])\s+)|(?:\s+[—–]\s+)|(?:\s+-\s+))/;
  function nqStripAdmin(line) {
    const pieces = line.split(NQ_CLAUSE);   // [seg, sep, seg, sep, ...]
    let out = '';
    let prevKept = -2;
    for (let i = 0; i < pieces.length; i += 2) {
      const seg = pieces[i];
      if (!seg || NQ_ADMIN.test(seg)) continue;   // drop segment + its separator
      // Reuse the original separator only when it genuinely joined this segment
      // to the last one we kept — otherwise it belonged to dropped text.
      const sep = out ? (prevKept === i - 2 ? (pieces[i - 1] || ' ') : ' ') : '';
      out += sep + seg;
      prevKept = i;
    }
    return out.trim();
  }

  // Only a SUCCESSFUL read is cached. New Quizzes is React: the description can
  // mount after the first question, so caching an empty result would lock in the
  // miss for the whole attempt.
  let nqContextCache = '';
  function getNQQuizContext() {
    if (nqContextCache) return nqContextCache;
    try { nqContextCache = extractNQQuizContext(); } catch { nqContextCache = ''; }
    return nqContextCache;
  }

  // -- Shared figure ----------------------------------------------------------
  // The New Quizzes counterpart of the shared-figure code in quizSolver.js. Same
  // problem, same fix: extractNQQuizContext carries the stimulus BLOCK, but it
  // reads innerText, so a chart or table rendered as a picture arrives as
  // nothing and the question is answered blind.
  //
  // Hosts are found by the same one fact the text extractor keys off - a
  // .user_content that is NOT inside an sdk-item-wrapper is not a question - but
  // WITHOUT its length > 25 text gate: a block holding only a histogram has no
  // text at all, and that is precisely the block being looked for here.
  const NQ_STIMULUS_MAX_IMAGES = 2;
  const NQ_STIMULUS_MAX_DIM    = 1400;
  const NQ_STIMULUS_MIN_DIM    = 80;

  function nqStimulusHosts() {
    const hosts = [];
    if (!isNQPage()) return hosts;
    document.querySelectorAll('.user_content').forEach(el => {
      if (el.closest('[data-automation="sdk-item-wrapper"]')) return;  // a question
      if (el.closest('.answerly-nq-hint-area')) return;                // our own UI
      if (hosts.some(h => h.contains(el))) return;
      hosts.push(el);
    });
    return hosts;
  }

  function nqStimulusMediaIn(host) {
    const out = [];
    try {
      host.querySelectorAll('img, canvas').forEach(el => {
        if (el.tagName === 'IMG') {
          if (!el.getAttribute('src')) return;
          if (nqImageIsDecorative(el)) return;
        }
        const w = el.naturalWidth || el.width || 0;
        const h = el.naturalHeight || el.height || 0;
        if (w && h && (w < NQ_STIMULUS_MIN_DIM || h < NQ_STIMULUS_MIN_DIM)) return;
        out.push(el);
      });
    } catch { /* detached host */ }
    return out;
  }

  function nqDrawElToDataUrl(el) {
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

  function nqShrinkDataUrl(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
          if (!longEdge || longEdge <= NQ_STIMULUS_MAX_DIM) { resolve(dataUrl); return; }
          const scale = NQ_STIMULUS_MAX_DIM / longEdge;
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

  function nqMediaToDataUrl(el) {
    return new Promise((resolve) => {
      if (el.tagName === 'CANVAS') { resolve(nqDrawElToDataUrl(el)); return; }
      let src = '';
      try { src = el.currentSrc || el.getAttribute('src') || ''; } catch {}
      if (!src) { resolve(null); return; }
      if (/^blob:/i.test(src)) { resolve(nqDrawElToDataUrl(el)); return; }
      let settled = false;
      const fallBack = () => { if (!settled) { settled = true; resolve(nqDrawElToDataUrl(el)); } };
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

  // Only a SUCCESSFUL read is cached, for the same reason nqContextCache is:
  // New Quizzes is React and the stimulus can mount after the first question,
  // so caching an empty result would lock the miss in for the whole attempt.
  // Re-running costs nothing when there is no figure - the host scan finds no
  // media and never reaches a fetch.
  let nqStimulusCache   = null;
  let nqStimulusInFlight = null;
  function getNQStimulusImages() {
    if (nqStimulusCache && nqStimulusCache.length) return Promise.resolve(nqStimulusCache);
    if (nqStimulusInFlight) return nqStimulusInFlight;
    nqStimulusInFlight = (async () => {
      const els = [];
      for (const host of nqStimulusHosts()) {
        for (const el of nqStimulusMediaIn(host)) {
          if (els.length >= NQ_STIMULUS_MAX_IMAGES) break;
          els.push(el);
        }
        if (els.length >= NQ_STIMULUS_MAX_IMAGES) break;
      }
      const outs = [];
      for (const el of els) {
        let url = null;
        try { url = await nqMediaToDataUrl(el); } catch {}
        if (!url) continue;
        try { url = await nqShrinkDataUrl(url); } catch {}
        if (url) outs.push(url);
      }
      return outs;
    })().catch(() => []).then((outs) => {
      if (outs.length) nqStimulusCache = outs;
      nqStimulusInFlight = null;
      return outs;
    });
    return nqStimulusInFlight;
  }

  function extractNQQuizContext() {
    if (!isNQPage()) return '';
    const blocks = [];
    document.querySelectorAll('.user_content').forEach(el => {
      if (el.closest('[data-automation="sdk-item-wrapper"]')) return;  // it's a question
      if (el.closest('.answerly-nq-hint-area')) return;                // our own UI
      // Skip a block whose text is already covered by an ancestor we took.
      if (blocks.some(b => b.contains(el))) return;
      const t = (el.innerText || '').trim();
      if (t.length > 25) blocks.push(el);
    });

    let ctx = blocks.map(el => (el.innerText || '').trim()).join('\n\n')
      .split('\n')
      .map(line => nqStripAdmin(line.trim()))
      .filter(Boolean)
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (ctx.length < 25) return '';
    if (ctx.length > 6000) ctx = ctx.slice(0, 6000).trim() + '…';
    return ctx;
  }

  // ── Extract question data ──────────────────────────────────────────────────
  function extractNQData(qEl) {
    // ── Question stem text ──────────────────────────────────────────────────
    // The stem is inside div[tabindex="-1"]. We take its first .user_content.enhanced
    // to avoid capturing text from the answer labels (which also use that class).
    const stemContainer = qEl.querySelector('div[tabindex="-1"]');
    const stemContent   = stemContainer
      ? stemContainer.querySelector('.user_content.enhanced')
      : qEl.querySelector('.user_content.enhanced');
    const questionText = nqStemWithoutSelectOptions(stemContent) || nqStemText(stemContent);

    // ── Question type ───────────────────────────────────────────────────────
    const typeEl       = qEl.querySelector('[data-automation="sdk-interaction-type-name-div"]');
    const questionType = typeEl ? typeEl.innerText.trim() : '';

    // ── Answer inputs ───────────────────────────────────────────────────────
    const radios     = Array.from(qEl.querySelectorAll('input[type="radio"]'));
    const checkboxes = Array.from(qEl.querySelectorAll('input[type="checkbox"]'));
    const inputs     = radios.length > 0 ? radios : checkboxes;

    const seen            = new Set();
    const options         = [];
    const inputOptionPairs = [];

    inputs.forEach(input => {
      const labelText = getNQLabelText(input, qEl);
      if (labelText && !seen.has(labelText)) {
        seen.add(labelText);
        options.push(labelText);
        inputOptionPairs.push({ input, labelText });
      }
    });

    // ── Text / fill-in-blank inputs ─────────────────────────────────────────
    // A native New Quizzes combobox IS an <input type="text">, so without the
    // role filter every matching and dropdown question looked like a
    // fill-in-the-blank and we tried to TYPE into controls that only accept a
    // click on a popup option. Dropdown blanks are also readOnly, which the
    // old filter ignored because it only checked `disabled`.
    const textInputEls = Array.from(
      qEl.querySelectorAll('input[type="text"], input[type="number"], textarea')
    ).filter(el => !el.disabled && !el.readOnly &&
                   el.getAttribute('role') !== 'combobox' &&
                   (el.offsetWidth || el.offsetHeight));

    // ── Dropdowns (matching / inline select) ────────────────────────────────
    // Fail closed: on any error, behave exactly as the engine did before
    // dropdown support existed rather than losing the whole question.
    let dropdownRows = [];
    try { dropdownRows = nqDropdownRows(qEl); } catch { dropdownRows = []; }

    // Presence is cheap and synchronous; the options behind each one are not,
    // so they are harvested later only if the question is actually solved.
    let comboEls = [];
    try { comboEls = nqComboEls(qEl); } catch { comboEls = []; }

    return { questionText, questionType, options, inputOptionPairs, textInputEls, dropdownRows, comboEls };
  }

  // Screen-reader status text ("Not Selected" / "Selected") that Canvas hides
  // visually but innerText still reads. Same rules as quizSolver.js: strip only
  // a leading token, or a trailing one that follows punctuation or a newline.
  const NQ_A11Y_LEAD_RE  = /^(?:not\s+selected|selected)[\s,;:\-–—]+/i;
  const NQ_A11Y_TRAIL_RE = /(^|\n|[.,;:)\]!?])[\s,;:\-–—]*(?:not\s+selected|selected)\s*$/i;
  function nqStripA11yStatus(text) {
    let t = String(text || '').trim();
    if (!t) return t;
    t = t.replace(NQ_A11Y_LEAD_RE, '').trim();
    t = t.replace(NQ_A11Y_TRAIL_RE, '$1').replace(/[\s,;:\-–—]+$/, '').trim();
    if (/^(?:not\s+selected|selected)$/i.test(t)) return '';
    return t;
  }

  // ── Get label text for a radio/checkbox input ──────────────────────────────
  // New Quizzes wraps inputs inside <label> elements or uses label[for="id"].
  // Reads through nqStemText so an option rendered as an equation image yields
  // its LaTeX rather than an empty string — options are just as likely to be
  // maths pictures as the question stem is.
  function getNQLabelText(input, scope) {
    return nqStripA11yStatus(rawNQLabelText(input, scope));
  }
  function rawNQLabelText(input, scope) {
    // 1. Input is a descendant of <label>
    const wrappedLabel = input.closest('label');
    if (wrappedLabel) return nqStemText(wrappedLabel);
    // 2. Explicit label[for="inputId"]
    if (input.id) {
      const explicit = (scope || document).querySelector(`label[for="${CSS.escape(input.id)}"]`)
                    || document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      if (explicit) return nqStemText(explicit);
    }
    // 3. Next sibling element
    const sib = input.nextElementSibling;
    if (sib && sib.tagName !== 'INPUT') return nqStemText(sib);
    // 4. Parent container text (minus the input's value)
    const parent = input.parentElement;
    if (parent) return nqStemText(parent).replace(input.value || '', '').trim();
    return '';
  }

  // ── Normalize text for fuzzy matching ─────────────────────────────────────
  function normalizeText(s) {
    return s.trim().toLowerCase()
      .replace(/^[a-z]\.\s+/i, '')   // strip "a. "
      .replace(/^[a-z]\)\s+/i, '')   // strip "a) "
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

  // ── Click a radio/checkbox input (React-compatible) ───────────────────────
  // New Quizzes uses React. We fire a real click event so React's delegated
  // event system picks it up at the root, and also dispatch change/input for
  // older React versions that listen to those.
  function clickNQInput(input) {
    input.click();
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('input',  { bubbles: true }));
  }

  // ── Auto-select the answer in a NQ question ────────────────────────────────
  // Finds the ONE option best matching a single answer string. Mirrors the
  // Classic engine's matchOptionIndex: exact → length-guarded includes (both
  // directions) → bare letter indicator. Returns -1 when nothing is a confident
  // match, so a vague part never sweeps in the wrong box.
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

  function matchNQOptionIndex(inputOptionPairs, ansStr) {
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
    for (let i = 0; i < inputOptionPairs.length; i++) {
      const raw = String((inputOptionPairs[i] || {}).labelText || '').trim();
      if (!raw) continue;
      const rawBare = raw.replace(/[.)\]:,;]+$/, '').trim();
      if (raw === a || rawBare === aBare) return i;
    }
    const aNorm  = normalizeText(a);
    const labels = inputOptionPairs.map(p => normalizeText(p.labelText));
    for (let i = 0; i < labels.length; i++) if (labels[i] && labels[i] === aNorm) return i;
    for (let i = 0; i < labels.length; i++) {
      const L = labels[i]; if (!L) continue;
      if ((aNorm.length >= 2 && L.includes(aNorm)) || (L.length >= 2 && aNorm.includes(L))) return i;
    }
    const ref = a.toLowerCase()
      .replace(/^(the\s+)?(correct\s+)?(answer|choice|option)\s*(is|:)?\s*/i, '')
      .replace(/[.)\]:]+$/, '').trim();
    const lm = ref.match(/^\(?([a-h])\)?$/i);
    if (lm) { const i = lm[1].toLowerCase().charCodeAt(0) - 97; if (inputOptionPairs[i]) return i; }
    // Last: the same number written another way ("0.196" vs ".196.").
    return uniqueNumericIndex(inputOptionPairs.map(p => p.labelText), a);
  }

  // `parts` is the backend's answerParts — the exact option strings it chose.
  // Preferring it is what stops an option that legitimately CONTAINS a comma
  // ("Short, terse") being split into fragments that match nothing.
  function autoSelectNQAnswer(qEl, answer, inputOptionPairs, parts, indexes) {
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
        for (const pair of (inputOptionPairs || [])) {
          const raw = String((pair && pair.labelText) || '').trim();
          if (!raw) continue;
          if (raw === rawA || raw.replace(/[.)\]:,;]+$/, '').trim() === bareA) {
            clickNQInput(pair.input); return true;
          }
        }
      }
    }

    if (!inputOptionPairs || inputOptionPairs.length === 0) return false;

    const answerNorm  = normalizeText(answer);
    const answerLower = answer.trim().toLowerCase();
    const usableParts = Array.isArray(parts) && parts.length > 0 &&
                        parts.every(p => typeof p === 'string' && p.trim());
    const targets     = answer.split(',').map(a => normalizeText(a)).filter(Boolean);
    const rawTargets  = answer.split(',').map(a => a.trim().toLowerCase()).filter(Boolean);

    // ── Multi-select (checkboxes) ─────────────────────────────────────────
    const isCheckbox = inputOptionPairs[0]?.input.type === 'checkbox';
    if (isCheckbox) {
      // Match EACH chosen string to ONE box. Splitting only on separators that
      // cannot appear inside an option (newline / semicolon, and a comma not
      // inside brackets) keeps comma-bearing options whole when answerParts is
      // missing; with answerParts there is no splitting at all.
      const partList = (usableParts
        ? parts.map(p => String(p).trim())
        : answer.split(/[\n;]+|,(?![^)]*\))/).map(s => s.trim())).filter(Boolean);

      const chosen = new Set();
      for (const part of partList) {
        const i = matchNQOptionIndex(inputOptionPairs, part);
        if (i >= 0) chosen.add(i);
      }
      if (chosen.size > 0) {
        // Deliberately NOT capped below the option count: a select-all whose
        // options are all true must be able to tick every box. The old guard
        // (toCheck.length < inputOptionPairs.length) made that case select
        // nothing at all.
        let any = false;
        inputOptionPairs.forEach((p, i) => {
          if (chosen.has(i) && !p.input.checked) { clickNQInput(p.input); any = true; }
        });
        if (any || [...chosen].every(i => inputOptionPairs[i] && inputOptionPairs[i].input.checked)) return true;
      }
      return false;
    }

    // ── Single select (radios) ────────────────────────────────────────────
    const target    = targets[0]    || answerNorm;
    const targetRaw = rawTargets[0] || answerLower;

    // Pass 0 — INDICATOR-ONLY, and it must run before any fuzzy pass. This is the
    // fix quizSolver.js has carried for a long time and this engine never got.
    // An answer that is only a reference - "B", "Option B", "The answer is D",
    // "(3)" - is authoritative about WHICH option, and the fuzzy passes below
    // treat it as text: a bare "b" "includes"-matches the first label holding
    // that letter. Measured against this function: "B" picked Ribosome over
    // Mitochondrion and "C" picked Nucleus over Ribosome - a confident WRONG
    // click, worse than none - while "Option B" and "The answer is D" picked
    // nothing at all.
    //
    // It reaches here more than it looks like it should. The text route maps
    // the model's letter to option text server-side, but the screenshot route
    // does not: in real logged traffic 2.9% of screenshot answers were a bare
    // letter, and New Quizzes' screenshot stealth hands them straight to this.
    //
    // A token that reads exactly like one of the options is the answer itself,
    // not a position ("3" on a 5 / 4 / 2 / 3 question), so it is left alone.
    {
      const ref = answerLower
        .replace(/^(the\s+)?(correct\s+)?(answer|choice|option)\s*(is|:)?\s*/i, '')
        .replace(/[.)\]:]+$/, '')
        .trim();
      const refNorm = normalizeText(ref);
      const isOwnOptionText = !!refNorm && inputOptionPairs.some(p => normalizeText(p.labelText || '') === refNorm);
      let idx = -1;
      if (!isOwnOptionText) {
        const lm = ref.match(/^\(?([a-h])\)?$/i);
        if (lm) idx = lm[1].toLowerCase().charCodeAt(0) - 97;
        if (idx < 0) { const nm = ref.match(/^\(?([1-9])\)?$/); if (nm) idx = parseInt(nm[1], 10) - 1; }
      }
      if (idx >= 0 && inputOptionPairs[idx]) { clickNQInput(inputOptionPairs[idx].input); return true; }
    }

    // Pass 1: exact normalized match
    for (const { input, labelText } of inputOptionPairs) {
      if (normalizeText(labelText) === target) { clickNQInput(input); return true; }
    }
    // Pass 2: normalized includes. Guarded to 2+ characters on both sides, as in
    // quizSolver.js: a 1-character string "includes"-matches almost anything, and
    // an EMPTY label is contained in every answer.
    for (const { input, labelText } of inputOptionPairs) {
      const lNorm = normalizeText(labelText);
      if (!lNorm) continue;
      if ((target.length >= 2 && lNorm.includes(target)) ||
          (lNorm.length >= 2 && target.includes(lNorm))) { clickNQInput(input); return true; }
    }
    // Pass 3: raw case-insensitive includes (same guard)
    for (const { input, labelText } of inputOptionPairs) {
      const lLow = labelText.toLowerCase();
      if (!lLow) continue;
      if ((targetRaw.length >= 2 && lLow.includes(targetRaw)) ||
          (lLow.length >= 2 && targetRaw.includes(lLow))) { clickNQInput(input); return true; }
    }
    // Pass 4: first 25 chars of normalized
    for (const { input, labelText } of inputOptionPairs) {
      const lNorm = normalizeText(labelText);
      if (lNorm.startsWith(target.slice(0, 25)) || target.startsWith(lNorm.slice(0, 25))) {
        clickNQInput(input); return true;
      }
    }
    // Pass 5: letter fallback — AI returned "B", "c", etc.
    if (/^[a-h]$/.test(target)) {
      const idx = target.charCodeAt(0) - 97; // 'a'→0
      if (inputOptionPairs[idx]) { clickNQInput(inputOptionPairs[idx].input); return true; }
    }
    // Pass 5b: the same number written another way - only reached when every
    // text pass above has already failed.
    {
      const i = uniqueNumericIndex(inputOptionPairs.map(p => p.labelText), answer);
      if (i >= 0 && inputOptionPairs[i]) { clickNQInput(inputOptionPairs[i].input); return true; }
    }

    // Pass 7: positional fallback, mirroring quizSolver.js. Every text pass has
    // failed, which on a maths question usually means the option text moved
    // under us - Canvas renders MathJax after we read the options, so the label
    // we match against is not the label we sent. The backend already knows
    // WHICH option the model chose, so use that rather than lose a correct
    // answer. Last on purpose: text is the better signal whenever it works.
    if (Array.isArray(indexes) && indexes.length) {
      const isRadio = !!(inputOptionPairs[0] && inputOptionPairs[0].input &&
                         inputOptionPairs[0].input.type === 'radio');
      let placed = false;
      for (const i of indexes) {
        if (i >= 0 && i < inputOptionPairs.length && inputOptionPairs[i]) {
          clickNQInput(inputOptionPairs[i].input);
          placed = true;
          if (isRadio) break;            // a radio group takes exactly one
        }
      }
      if (placed) return true;
    }

    return false;
  }

  // ── Auto-fill a text/number input (React-compatible) ──────────────────────
  // Uses the native value setter so React's controlled component state updates.
  // Writes one value into one box. New Quizzes is React, so the value must go in
  // through the native property setter or React's synthetic guard swallows it.
  function setNQInputValue(el, val) {
    if (!el) return;
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (nativeSetter) nativeSetter.call(el, String(val ?? ''));
    else el.value = String(val ?? '');
    el.dispatchEvent(new Event('input',  { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
  }

  // Splits one answer string into exactly n pieces, stripping any letter/number
  // prefix the model echoed and any trailing "(working)". Returns null when the
  // count doesn't match, so the caller can fall back safely instead of guessing.
  // Mirrors splitForBlanks() in quizSolver.js — keep the two in step.
  function nqSplitForBlanks(answer, n) {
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

  // Fills text inputs. One box gets the whole answer. Several boxes get one value
  // each, in order — from `parts` when the backend supplied them, else split
  // heuristically. If nothing maps cleanly, fall back to filling only the first
  // box rather than scattering wrong values across all of them.
  // ── The element on the page, not the one we captured ─────────────────────
  // extractNQData() collects the inputs before the solve round-trip, and the
  // player re-renders an item when an answer saves, so those references can be
  // detached orphans by the time the answer arrives. Writing to an orphan
  // succeeds silently and the live page keeps its empty box.
  //
  // Proven on Classic, where the same bug lost a customer five marks on a
  // five-blank question (0 of 5 landed while every fill reported success).
  // New Quizzes gives its inputs stable id and name attributes
  // (RadioInput___0, interaction_41232_1), so either can find the replacement.
  function nqLiveEl(el, qEl) {
    try {
      if (!el) return null;
      if (el.isConnected) return el;
      const root = (qEl && qEl.isConnected) ? qEl : document;
      const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&');
      if (el.id)   { const byId = root.querySelector('#' + esc(el.id)); if (byId) return byId; }
      if (el.name) { const byName = root.querySelector('[name="' + esc(el.name) + '"]'); if (byName) return byName; }
      return null;
    } catch { return el.isConnected ? el : null; }
  }

  // Re-write any blank the player threw away. Only ever fills an EMPTY box, so
  // it cannot overrule the student or a value already placed. Two passes at
  // most, so a player that re-renders on every keystroke cannot loop forever.
  function nqSettleTextInputs(qEl, plan) {
    let repaired = 0;
    if (!Array.isArray(plan) || !plan.length) return repaired;
    for (let pass = 0; pass < 2; pass++) {
      let fixed = 0;
      for (const item of plan) {
        if (!item || item.value == null || item.value === '') continue;
        const live = nqLiveEl(item.el, qEl);
        if (!live || live.disabled) continue;
        if (String(live.value || '').trim()) continue;      // already answered
        setNQInputValue(live, item.value);
        if (String(live.value || '').trim()) { fixed++; repaired++; }
      }
      if (!fixed) break;
    }
    return repaired;
  }

  function autoFillNQText(inputEls, answer, parts, qEl) {
    const els = Array.from(inputEls || [])
      .map(el => nqLiveEl(el, qEl) || el)
      .filter(el => el && !el.disabled);
    if (!els.length) return false;

    const plan = [];
    const put = (el, value) => { setNQInputValue(el, value); plan.push({ el, value }); };

    if (els.length === 1) { put(els[0], answer); }
    else {
      const values = (Array.isArray(parts) && parts.length === els.length) ? parts
                   : nqSplitForBlanks(answer, els.length);
      if (!values) put(els[0], answer);
      else els.forEach((el, i) => put(el, values[i]));
    }
    nqSettleTextInputs(qEl, plan);
    return true;
  }

  // ── Dropdown / matching support ───────────────────────────────────────────
  // New Quizzes renders Matching and inline-dropdown questions with native
  // <select> elements. This is written to fail closed: if a question has no
  // usable <select>, nqDropdownRows() returns [] and every caller falls through
  // to the existing radio/checkbox/text paths untouched.
  function autoSelectNQDropdown(selectEl, answer) {
    const target = String(answer || '').trim().toLowerCase();
    if (!selectEl || !target) return false;

    const doSelect = (i) => {
      // React tracks <select> value the same way it tracks inputs.
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      if (nativeSetter) nativeSetter.call(selectEl, selectEl.options[i].value);
      else selectEl.selectedIndex = i;
      ['input', 'change'].forEach(t => selectEl.dispatchEvent(new Event(t, { bubbles: true })));
    };
    const usable = (i) => {
      const t = selectEl.options[i].text.trim().toLowerCase();
      return t && !t.startsWith('[') && !t.startsWith('(') ? t : null;
    };

    // Pass 1: exact match — most reliable, avoids "5" matching "15"
    for (let i = 0; i < selectEl.options.length; i++) {
      const t = usable(i); if (t && t === target) { doSelect(i); return true; }
    }
    // Pass 2: option contains the answer ("paris" → "Paris, France")
    for (let i = 0; i < selectEl.options.length; i++) {
      const t = usable(i); if (t && t.includes(target)) { doSelect(i); return true; }
    }
    // Pass 3: answer contains the option — only for substantial strings, so short
    // numbers can't match inside longer ones.
    for (let i = 0; i < selectEl.options.length; i++) {
      const t = usable(i); if (t && t.length >= 6 && target.includes(t)) { doSelect(i); return true; }
    }
    return false;
  }

  // Collects every visible <select> in a question along with its row label.
  function nqDropdownRows(qEl) {
    const rows = [];
    qEl.querySelectorAll('select').forEach(sel => {
      if (sel.disabled) return;
      if (!sel.offsetWidth && !sel.offsetHeight) return;   // hidden internal select

      const options = [];
      sel.querySelectorAll('option').forEach(opt => {
        const t = opt.textContent.trim();
        if (t && !t.startsWith('[') && !t.startsWith('(')) options.push(t);
      });
      if (!options.length) return;

      // Row label — the prompt this dropdown answers. Try the accessible name
      // first (New Quizzes labels its selects for screen readers), then the
      // table row or nearest container, minus the select's own text.
      let label = '';
      const clean = (s) => String(s || '')
        .replace(/\[\s*(?:Select|Choose|Answer)\s*\]/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
      // innerText respects layout, so it drops visually-hidden screen-reader
      // text that would otherwise pollute the label. textContent is the fallback
      // for any element where innerText isn't populated.
      const elText = (el) => !el ? '' : (el.innerText != null ? el.innerText : el.textContent);

      // Never let a label heuristic throw — this runs inside extractNQData, and
      // an exception here would abort button injection for the whole page. A
      // missing label only costs some prompt quality; a throw costs everything.
      try {
        const labelledBy = sel.getAttribute('aria-labelledby');
        if (labelledBy) {
          label = clean(labelledBy.split(/\s+/)
            .map(id => elText(document.getElementById(id)))
            .join(' '));
        }
        if (!label) label = clean(sel.getAttribute('aria-label'));
        if (!label && sel.id && typeof CSS !== 'undefined' && CSS.escape) {
          label = clean(elText(document.querySelector(`label[for="${CSS.escape(sel.id)}"]`)));
        }
        if (!label) {
          const tr = sel.closest('tr');
          if (tr) {
            const cell = Array.from(tr.children).find(td => !td.contains(sel));
            label = clean(elText(cell));
          }
        }
        if (!label) {
          // A dropdown inside a sentence: its label is the words just before it,
          // stopping at the previous dropdown (then the words after it), as
          // quizSolver.js does. The ancestor fallback below took the WHOLE
          // sentence, every other dropdown's option list included — "The capital
          // of France is Berlin Paris Madrid and the capital of Japan is Seoul
          // Beijing Tokyo" — which went to the model as prose and was printed on
          // the student's answer card. If the select is wrapped on its own, look
          // beside the wrapper instead.
          const hasSelect = (n) => n.nodeType === 1 && (n.tagName === 'SELECT' || !!n.querySelector('select'));
          const beside = (start, back) => {
            let text = '';
            for (let n = start; n && !hasSelect(n); n = back ? n.previousSibling : n.nextSibling) {
              const t = n.nodeType === 3 ? n.textContent : n.nodeType === 1 ? elText(n) : '';
              text = back ? t + text : text + t;
              if (text.trim().length > 100) break;
            }
            return clean(back ? text.slice(-80) : text.slice(0, 80));
          };
          let anchor = sel;
          for (let hops = 0; hops < 3 && !label; hops++) {
            label = beside(anchor.previousSibling, true) || beside(anchor.nextSibling, false);
            const up = anchor.parentElement;
            if (!up || up.querySelectorAll('select').length !== 1) break;
            anchor = up;
          }
        }
        if (!label) {
          // Nearest ancestor that holds more than just this select.
          let node = sel.parentElement;
          for (let hops = 0; node && hops < 4; hops++, node = node.parentElement) {
            const text = clean(elText(node));
            if (text && text.length > 1) { label = text; break; }
          }
        }
      } catch { label = ''; }

      rows.push({ label, selectEl: sel, options });
    });
    return rows;
  }

  // A Matching question is 2+ dropdowns that all draw from one shared pool of
  // options. Those must be solved in ONE call so the model can distribute the
  // answers without repeating itself. Anything else is solved per-dropdown.
  function isNQMatching(rows) {
    if (rows.length < 2) return false;
    // Fill-in-the-blank dropdowns also share one option list, so "same options"
    // alone misreads them as matching — and matching is solved as a bijection,
    // one option used once, which is wrong for blanks where the same word can
    // be the answer twice. New Quizzes labels those blanks generically
    // ("Question Blank 1 of 2") while real matching rows carry the prompt text
    // ("Orange oval labelled A"), so the label tells the two apart. Both
    // observed on live take pages, 2026-10-08.
    if (rows.every(r => /^question blank \d+ of \d+$/i.test(String(r.label || '').trim()))) return false;
    const first = JSON.stringify([...rows[0].options].sort());
    return rows.every(r => JSON.stringify([...r.options].sort()) === first);
  }

  // Solves every dropdown in a question.
  // Calls done(filledCount, results) where results is [{ label, answer }].
  // ── Native New Quizzes comboboxes ──────────────────────────────────────────
  // Measured on a real take page (canvaslite, 2026-10-08): native New Quizzes
  // renders BOTH matching rows and fill-in-the-blank dropdown blanks as
  // Instructure UI comboboxes, and there is not a single <select> on the page:
  //
  //   <input type="text" role="combobox" aria-haspopup="listbox"
  //          aria-label="Answer for prompt 1 Orange oval labelled A">
  //
  // nqDropdownRows() only ever queried select elements, so on native New
  // Quizzes these questions were captured, answered correctly, and then filled
  // nothing at all — silently, exactly like the essay bug. The select code was
  // presumably right for the old quiz-lti iframe; Canvas enforced the native
  // build on 2026-08-15 and the markup changed underneath it.
  //
  // Two things make this harder than a <select>:
  //  * The options do not exist in the DOM until the control is opened, so they
  //    cannot be read up front and are not visible in a screenshot either. The
  //    model therefore cannot see the choices unless we harvest them first.
  //  * The open listbox is portalled to document level, OUTSIDE the question,
  //    so it must be looked up globally rather than within qEl.
  const nqWait = (ms) => new Promise(r => setTimeout(r, ms));

  function nqComboEls(qEl) {
    try {
      return Array.from(qEl.querySelectorAll('input[role="combobox"]'))
        .filter(el => !el.disabled && (el.offsetWidth || el.offsetHeight));
    } catch { return []; }
  }

  // "Answer for prompt 1 Orange oval labelled A" -> "Orange oval labelled A".
  // The prefix is boilerplate New Quizzes adds for screen readers; the rest is
  // the row prompt, which is what tells us which answer belongs to this row.
  // Measured: aria-label is NULL on these; the text lives in the associated
  // <label>, as "Answer for prompt 1 Orange oval labelled A". Strip that
  // screen-reader prefix AFTER picking the source, not before — doing it first
  // ran the strip against an empty string and left the prefix in the label,
  // which is the text we hand the model to decide which row is which.
  function nqComboLabel(cb) {
    let l = cb.getAttribute('aria-label') || '';
    if (!l.trim() && cb.labels && cb.labels[0]) l = cb.labels[0].innerText || '';
    return l.replace(/^\s*answer\s+for\s+prompt\s+\d+\s*/i, '')
            .replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  const nqNorm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const NQ_PLACEHOLDER = /^(choose your answer\.*|select\b.*|\[.*\])$/i;

  // Scope the listbox to THIS control via aria-controls, which New Quizzes sets
  // to its own list id ("Selectable___0-list") while open. A global
  // querySelector('[role="listbox"]') is wrong and was measurably wrong: open
  // menus accumulate in the document, so the global lookup kept returning the
  // first one and answers landed in the wrong rows — on a live matching
  // question that produced row 2 = Ribosome, row 3 = Mitochondrion, row 1
  // blank, from three correct answers.
  function nqOpenListbox(cb) {
    try { cb.focus(); cb.click(); } catch { return Promise.resolve(null); }
    return (async () => {
      // Poll rather than wait a fixed time: the listbox is a React portal and
      // appears a frame or two later, sometimes slower on a loaded page.
      for (let i = 0; i < 14; i++) {
        await nqWait(55);
        const id = cb.getAttribute('aria-controls');
        const lb = id ? document.getElementById(id) : null;
        if (lb && lb.querySelector('[role="option"]')) return lb;
      }
      return null;
    })();
  }

  // Escape does NOT close these — verified on a live page, aria-expanded stayed
  // "true" after a synthetic Escape keydown and the menus stacked up. Clicking
  // the control toggles it shut, which is what actually works.
  async function nqCloseListbox(cb) {
    try {
      if (cb.getAttribute('aria-expanded') === 'true') { cb.click(); await nqWait(120); }
    } catch {}
  }

  // Open each control once to read its choices, then close it again. This is
  // the only way to learn them, and it is why a combobox question cannot be
  // answered from a screenshot alone.
  async function nqHarvestCombos(qEl) {
    const rows = [];
    for (const cb of nqComboEls(qEl)) {
      const lb = await nqOpenListbox(cb);
      const options = lb
        ? Array.from(lb.querySelectorAll('[role="option"]'))
            .map(o => (o.textContent || '').trim())
            .filter(t => t && !NQ_PLACEHOLDER.test(t))
        : [];
      await nqCloseListbox(cb);
      if (options.length) rows.push({ comboEl: cb, label: nqComboLabel(cb), options });
    }
    return rows;
  }

  async function nqSelectCombo(cb, answer) {
    const want = nqNorm(answer);
    if (!cb || !want) return false;
    const lb = await nqOpenListbox(cb);
    if (!lb) return false;
    const opts = Array.from(lb.querySelectorAll('[role="option"]'));
    // Case-sensitive exact match FIRST. nqNorm() lowercases, so AA / Aa / aa
    // collapse to one string and whichever option comes first wins, whatever the
    // model answered - the same collapse fixed on the radio, checkbox and Classic
    // dropdown paths. On native New Quizzes every matching row and dropdown blank
    // is one of these comboboxes, so a genetics or chemistry matching question
    // lost every row that differed only by case. Strictly additive: an exact
    // case-sensitive hit cannot be the wrong option.
    const rawWant  = String(answer || '').replace(/\s+/g, ' ').trim();
    const bareWant = rawWant.replace(/[.)\]:,;]+$/, '').trim();
    const rawOf    = o => String(o.textContent || '').replace(/\s+/g, ' ').trim();
    // Then the original ladder: exact, prefix, containment either way, so an
    // answer slightly longer or shorter than the label still lands. The prefix
    // passes are now held to 2+ characters like every other path: a 1-character
    // answer "starts" any option with that letter, and an option that normalises
    // to a single character is the start of almost any answer.
    const hit = opts.find(o => rawOf(o) === rawWant || (bareWant && rawOf(o).replace(/[.)\]:,;]+$/, '').trim() === bareWant))
             || opts.find(o => nqNorm(o.textContent) === want)
             || opts.find(o => want.length >= 2 && nqNorm(o.textContent).startsWith(want))
             || opts.find(o => nqNorm(o.textContent).length >= 2 && want.startsWith(nqNorm(o.textContent)))
             || opts.find(o => nqNorm(o.textContent).includes(want) && want.length > 2)
             || opts.find(o => want.includes(nqNorm(o.textContent)) && nqNorm(o.textContent).length > 2)
             // Last: the same number written another way ("0.196" vs ".196.").
             || opts[uniqueNumericIndex(opts.map(rawOf), answer)];
    if (!hit) { await nqCloseListbox(cb); return false; }
    const chosen = nqNorm(hit.textContent);
    try { hit.click(); } catch { await nqCloseListbox(cb); return false; }
    await nqWait(130);
    // Confirm the control actually took it rather than assuming the click won.
    const v = nqNorm(cb.value);
    return !!v && !NQ_PLACEHOLDER.test(v) && (v === chosen || chosen.startsWith(v) || v.startsWith(chosen));
  }

  // True when a row has not been answered yet, for either shape.
  function nqRowIsEmpty(row) {
    if (row && row.selectEl) return row.selectEl.selectedIndex <= 0;
    if (row && row.comboEl) {
      const v = nqNorm(row.comboEl.value);
      return !v || NQ_PLACEHOLDER.test(v);
    }
    return false;
  }

  // One setter for both shapes, so every caller stops caring which one the
  // page happens to use. A <select> stays synchronous underneath.
  // qEl is optional: solveNQDropdowns() does not have the question element in
  // scope, and nqLiveEl() falls back to a page-wide lookup there. That is
  // correct here because New Quizzes ids and names are unique across the page
  // (RadioInput___0, interaction_41232_1 - checked on a live take page), so
  // there is nothing for an unscoped query to collide with.
  function setNQRowAnswer(row, answer, qEl) {
    if (row && row.selectEl) {
      // Re-find it: a re-render between the solve and the fill leaves the
      // captured <select> detached, and setting an orphan changes nothing.
      const live = nqLiveEl(row.selectEl, qEl) || row.selectEl;
      return Promise.resolve(autoSelectNQDropdown(live, answer));
    }
    // A combobox is an InstUI widget driven by keystrokes rather than a
    // value, so there is nothing to write directly. It can still be re-found
    // when it carries an id or name, which New Quizzes usually gives it; when
    // it does not, nqLiveEl returns null and the original element is used,
    // which is no worse than before.
    if (row && row.comboEl) {
      const liveCombo = nqLiveEl(row.comboEl, qEl) || row.comboEl;
      return nqSelectCombo(liveCombo, answer);
    }
    return Promise.resolve(false);
  }

  // Selects if the page has them, comboboxes otherwise. Never both: a question
  // is one shape or the other, and harvesting comboboxes costs real time.
  async function nqAnswerRows(qEl) {
    let rows = [];
    try { rows = nqDropdownRows(qEl); } catch { rows = []; }
    if (rows.length) return rows;
    return await nqHarvestCombos(qEl);
  }

  // ── New Quizzes "Ordering" questions ──────────────────────────────────────
  // The one question type the engine never touched. Its rows are drag-and-drop,
  // so extractNQData finds nothing to fill and an Ordering question fell into
  // the same bucket as an essay: "use the screenshot tool". The screenshot path
  // then had nothing on the page to write its answer into either, and when the
  // model replied with a letter rather than text even the fallback toast was
  // skipped — the capture finished in total silence. Reported 2026-12-04 as
  // "sentence-ordering quizzes don't work, not even with screenshots".
  //
  // We never synthesise a drag. Every row carries the control Canvas ships for
  // keyboard users: a role=button with aria-haspopup whose menu is Move Up /
  // Move Down. Clicking those is ordinary DOM clicking and it goes through
  // Canvas's own state — a list reordered this way was submitted on real Canvas
  // (canvaslite course 590, 2026-12-04) and scored 5/5.
  function nqOrderingRowEls(qEl) {
    return Array.from(qEl.querySelectorAll('[draggable="true"]'))
      .filter(r => r.querySelector('[role="button"][aria-haspopup]'));
  }

  // The row's own text with Canvas's scaffolding taken out. Each row repeats
  // itself three times over: a screen-reader line ("Position 1. Reorder Choice:
  // …"), an aria-hidden position number, and a read-only position box. Sending
  // any of that to the model buries the choice and makes two rows look alike.
  function nqOrderingText(row) {
    try {
      const c = row.cloneNode(true);
      c.querySelectorAll('[class*="screenReaderContent"], [aria-hidden="true"], input, textarea')
        .forEach(n => n.remove());
      return (c.innerText || '').replace(/\s+/g, ' ').trim();
    } catch { return ''; }
  }

  // Treated as an ordering question only when every row yields its own distinct
  // text. A row whose choice is a picture comes back empty, and two rows with
  // the same text make the reorder ambiguous — in both cases the list is left
  // alone rather than shuffled on a guess.
  function nqOrderingItems(qEl) {
    const rows = nqOrderingRowEls(qEl);
    if (rows.length < 2) return [];
    const texts = rows.map(nqOrderingText);
    if (texts.some(t => !t)) return [];
    if (new Set(texts).size !== texts.length) return [];
    return texts;
  }

  // Canvas's top_label / bottom_label, printed immediately above and below the
  // list ("First step" / "Last step", "Youngest" / "Oldest"). They are the only
  // thing that says which END the sequence starts from, so an answer that
  // ignores them can be exactly backwards.
  function nqOrderingLabels(qEl) {
    const rows = nqOrderingRowEls(qEl);
    if (rows.length < 2) return { top: '', bottom: '' };
    let anc = rows[0];
    for (let i = 0; i < 10 && anc && !rows.every(r => anc.contains(r)); i++) anc = anc.parentElement;
    const clean = (n) => {
      if (!n) return '';
      try {
        const c = n.cloneNode(true);
        c.querySelectorAll('[class*="screenReaderContent"]').forEach(x => x.remove());
        return (c.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      } catch { return ''; }
    };
    return { top: clean(anc && anc.previousElementSibling), bottom: clean(anc && anc.nextElementSibling) };
  }

  const nqSleep = ms => new Promise(r => setTimeout(r, ms));

  function nqOrderingTrigger(row) { return row.querySelector('[role="button"][aria-haspopup]'); }
  function nqOpenMenuItems() {
    return Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"]'));
  }

  // A menu left open from the previous step would be read as the next row's,
  // and every move after that would act on the wrong row. A no-op when nothing
  // is open, which is the normal case: both the trigger and a chosen item
  // close the menu themselves.
  async function nqDismissMenus() {
    if (!nqOpenMenuItems().length) return;
    const el = document.activeElement || document.body;
    ['keydown', 'keyup'].forEach(t => el.dispatchEvent(new KeyboardEvent(t,
      { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true })));
    await nqSleep(200);
  }

  // Is this really an up/down list, and which item means "up"?
  //
  // Never read the word: the menu labels are in whatever language the
  // student's Canvas runs in. The shape gives it away instead. The FIRST row
  // cannot move up and the LAST row cannot move down, so on a real ordering
  // list each of those two menus holds exactly ONE item and the two are
  // different — and the last row's is the one that means up.
  //
  // This same probe is what keeps us off the other drag-and-drop types.
  // Categorization and hot spot also have draggable rows with menus, and their
  // menus are not a pair of opposites; clicking into one blind would move a
  // student's answer somewhere they never asked for. If the shape does not
  // match, nothing is touched and the question falls back to the old
  // "can't be filled in automatically" handling.
  async function nqLearnMoveLabels(qEl) {
    const rows = nqOrderingRowEls(qEl);
    if (rows.length < 2) return { ok: false, up: null };
    const read = async (row) => {
      const trig = nqOrderingTrigger(row);
      if (!trig) return null;
      await nqDismissMenus();
      trig.click();
      await nqSleep(320);
      const labels = nqOpenMenuItems().map(m => (m.innerText || '').replace(/\s+/g, ' ').trim());
      trig.click();               // the trigger toggles its own menu shut again
      await nqSleep(200);
      await nqDismissMenus();
      return labels;
    };
    const first = await read(rows[0]);
    const last  = await read(rows[rows.length - 1]);
    const ok = !!first && !!last && first.length === 1 && last.length === 1 &&
               !!first[0] && !!last[0] && first[0] !== last[0];
    return { ok, up: ok ? last[0] : null };
  }

  async function nqMoveUp(row, upLabel) {
    const trig = nqOrderingTrigger(row);
    if (!trig) return false;
    await nqDismissMenus();
    trig.click();
    await nqSleep(240);
    const items = nqOpenMenuItems();
    if (!items.length) return false;
    // Fall back to the first item: a row that is not already at the top always
    // has an up, and Canvas lists up before down.
    const up = (upLabel && items.find(m => (m.innerText || '').replace(/\s+/g, ' ').trim() === upLabel)) || items[0];
    if (!up) { trig.click(); return false; }
    up.click();                   // acting on an item closes the menu by itself
    await nqSleep(280);
    return true;
  }

  // Selection sort from the top. Every move re-renders the list, so the rows
  // are re-read on each step instead of being held across one.
  async function nqApplyOrder(qEl, orderedTexts, upLabel) {
    let moves = 0;
    for (let p = 0; p < orderedTexts.length; p++) {
      for (let guard = 0; guard < orderedTexts.length + 2; guard++) {
        const rows = nqOrderingRowEls(qEl);
        if (rows.length !== orderedTexts.length) return { moves, placed: false };
        const i = rows.findIndex(r => nqOrderingText(r) === orderedTexts[p]);
        if (i < 0 || i <= p) break;        // already where it belongs, or gone
        if (!(await nqMoveUp(rows[i], upLabel))) return { moves, placed: false };
        moves++;
      }
    }
    const finalTexts = nqOrderingRowEls(qEl).map(nqOrderingText);
    const placed = finalTexts.length === orderedTexts.length &&
                   finalTexts.every((t, i) => t === orderedTexts[i]);
    return { moves, placed };
  }

  // One ordering solve: read the rows, ask the backend for the sequence, hand
  // the caller the item texts in that sequence. Callers decide whether to move
  // the page, show the list, or both.
  // done(orderedTexts, resp, unsupported, upLabel). The menus are probed
  // BEFORE the request goes out, so a drag-and-drop type we cannot drive never
  // costs the student a solve.
  function solveNQOrdering(qEl, questionText, done) {
    const items = nqOrderingItems(qEl);
    if (items.length < 2) { done(null, null, true, null); return; }
    nqLearnMoveLabels(qEl).then((move) => {
      if (!move.ok) { done(null, null, true, null); return; }
      const { top, bottom } = nqOrderingLabels(qEl);
      sendSolve(
        { type: 'SOLVE_ORDERING', question: questionText, items, topLabel: top, bottomLabel: bottom },
        (resp) => {
          if (chrome.runtime.lastError || !resp || resp.error || !Array.isArray(resp.order) ||
              resp.order.length !== items.length) {
            done(null, resp, false, move.up);
            return;
          }
          // Index back into the texts WE read, never the strings that came
          // back: a row is found again by exact text, so a reply that re-spaced
          // or re-worded one would silently stop matching its row.
          done(resp.order.map(n => items[n - 1]), resp, false, move.up);
        }
      );
    }).catch(() => done(null, null, true, null));
  }

  // Shown when the order came back but the page would not take it. The student
  // paid for the solve either way, so hand them the sequence to place.
  function showNQOrderingToast(orderedTexts) {
    showNQScreenshotToast({
      label: 'Ordering question',
      answer: orderedTexts.map((t, i) => (i + 1) + '. ' + t).join('\n'),
    });
  }

  function solveNQDropdowns(questionText, rows, done) {
    const baseQ = questionText.length > 800
      ? questionText.slice(0, 800).trim() + '...'
      : questionText.trim();
    let filled = 0;
    const results = [];

    if (isNQMatching(rows)) {
      sendSolve(
        { type: 'SOLVE_MATCHING', question: baseQ,
          rows: rows.map(r => ({ label: r.label, options: r.options })) },
        async (resp) => {
          if (!chrome.runtime.lastError && resp && resp.answers) {
            // Backend returns numbered keys: {"1": "answer", "2": "answer", ...}
            // Sequential, not forEach: a combobox has to be opened to be set,
            // and only one listbox can be open at a time. Setting them in
            // parallel makes each one close the previous one's popup.
            for (let i = 0; i < rows.length; i++) {
              const a = resp.answers[String(i + 1)];
              if (a && await setNQRowAnswer(rows[i], a)) filled++;
              results.push({ label: rows[i].label, answer: a || '—' });
            }
            reportOutcome(resp, filled === rows.length,
              filled === rows.length ? undefined : `matching: ${filled}/${rows.length} dropdowns set`);
          }
          done(filled, results);
        }
      );
      return;
    }

    // Independent dropdowns — one call each, staggered so we never burst.
    let i = 0;
    const next = () => {
      if (i >= rows.length) return done(filled, results);
      const row = rows[i++];
      const q = row.label ? `${baseQ}\n\nFor: "${row.label}"` : baseQ;
      sendSolve(
        { type: 'SOLVE_QUESTION', question: q, options: row.options },
        async (resp) => {
          const ok = !chrome.runtime.lastError && resp && !resp.error;
          const set = ok && await setNQRowAnswer(row, resp.answer);
          if (set) filled++;
          if (ok) reportOutcome(resp, set, set ? undefined : 'dropdown: no option matched');
          results.push({ label: row.label, answer: ok ? resp.answer : '—' });
          setTimeout(next, 400);
        }
      );
    };
    next();
  }

  // ── "Use the screenshot tool" toast ───────────────────────────────────────
  // Stealth mode shows no cards, so a question we can't auto-solve used to fail
  // completely silently — the student clicked and nothing happened. This says
  // why, in the same dim styling Classic uses (showScreenshotToast in
  // quizSolver.js — keep the two looks in step).
  //
  // Two looks, one component:
  //   normal  — full brightness, reads like any other notification
  //   stealth — dimmed and muted: no accent border, no drop shadow, lower
  //             contrast. Legible to the person using it, but it does not
  //             catch the eye of someone glancing at the screen.
  // Auto-dismisses after 5s in both; the X closes it immediately.
  function showNQScreenshotToast(opts = {}) {
    // In stealth puts nothing on screen - same rule as Classic. The message is
    // recorded for the popup instead so it is not lost.
    // ONE recorder, in both modes. Solve All reported the skip itself and then
    // called this, which in stealth reported it a second time; in normal mode
    // nothing here recorded at all. Classic had the identical pair of bugs.
    try {
      chrome.storage.local.set({ answerlySkippedImages: {
        ts: Date.now(), count: opts.count || 1,
        reason: opts.audio ? 'audio' : 'image',
      }});
      chrome.runtime.sendMessage(
        { type: 'REPORT_SKIPPED', count: opts.count || 1,
          reason: opts.audio ? 'audio' : 'image', quizTitle: getQuizTitle() },
        () => void chrome.runtime.lastError
      );
    } catch { /* context invalidated */ }
    if (stealthHidden) return;
    const dim = opts.dim !== undefined ? opts.dim : true;
    document.getElementById('answerly-nq-shot-toast')?.remove();

    const accent = theme.accentColor || DEFAULT_THEME.accentColor;
    const box = document.createElement('div');
    box.id = 'answerly-nq-shot-toast';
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
    // opts.label is the real question type read off the New Quizzes header
    // ("Categorization", "Ordering", "Hot Spot"), so the toast never mislabels
    // a drag-and-drop question as an essay.
    // opts.count is the Solve All case: N questions were skipped, so name the
    // number rather than a single question type.
    const what = opts.count
      ? (opts.count === 1 ? '1 question' : opts.count + ' questions')
      : (opts.label ? esc(opts.label) : 'This question');
    const them = (opts.count && opts.count > 1) ? 'them' : 'it';
    // opts.answer is the case where there was an answer and simply nothing on
    // the page to write it into: the New Quizzes drag-and-drop types
    // (Categorization, Hot Spot — Ordering now moves its own rows, and only
    // lands here when the menus refuse). Telling the student to "use the
    // screenshot tool" there would be absurd when they just did. Show the
    // answer instead so the solve is still worth something and they can place
    // it themselves.
    if (opts.answer) {
      msg.innerHTML =
        '<div style="font-weight:' + (dim ? '600' : '700') + ';margin-bottom:3px">' +
        '✏️ Fill this one in yourself</div>' +
        '<div style="opacity:.8;margin-bottom:5px">' + what +
        ' can’t be filled in automatically.</div>' +
        // pre-line: an ordering answer is one numbered line per item, and
        // without this the whole sequence collapsed onto a single line.
        '<div style="font-weight:600;line-height:1.45;white-space:pre-line">' + esc(opts.answer) + '</div>';
    } else {
    msg.innerHTML = opts.audio
      ? '<div style="font-weight:' + (dim ? '600' : '700') + ';margin-bottom:3px">' +
        '🔇 Audio question</div>' +
        what + ' need' + (opts.count && opts.count > 1 ? '' : 's') +
        ' you to listen. Answerly can’t hear audio, so ' + them +
        ' stayed blank rather than being guessed.'
      : '<div style="font-weight:' + (dim ? '600' : '700') + ';margin-bottom:3px">' +
        '📸 Screenshot needed</div>' +
        what + ' can’t be auto-answered — use the screenshot tool on ' + them + '.';
    }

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

  // ── HTML escape ───────────────────────────────────────────────────────────
  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── Crop helper ─────────────────────────────────────────────────────────────
  // viewportWidth/viewportHeight are the PARENT frame's dimensions (passed back
  // with the postMessage region), NOT the iframe's dimensions.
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
  function nqQuestionBottom(qEl) {
    let bottom;
    try { bottom = qEl.getBoundingClientRect().bottom; } catch { return null; }
    try {
      const all  = Array.from(findNQQuestions() || []);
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

  // Mirrors quizSolver.js: grab the part of the question below the fold so
  // rows that did not fit on screen still reach the model. Top frame only —
  // inside the legacy quiz-lti iframe the scroll that matters belongs to the
  // parent document, and scrolling the wrong one would capture the same view
  // twice. Native New Quizzes, which is every new install, runs in the top
  // frame, so that path is the one that matters.
  function captureNQOverflowSlices(qEl, maxExtra) {
    return new Promise((resolve) => {
      if (window.top !== window.self) return resolve([]);
      const startY = window.scrollY;
      const slices = [];
      const finish = () => { window.scrollTo(0, startY); resolve(slices); };
      let i = 0;
      const step = () => {
        if (i++ >= maxExtra) return finish();
        const far = nqQuestionBottom(qEl);
        if (far == null) return finish();
        if (far <= window.innerHeight + 2) return finish();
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
            const deep = nqQuestionBottom(qEl);
            const h = Math.min(deep == null ? b.bottom : deep, window.innerHeight) - y;
            if (w < 10 || h < 10) return finish();
            cropNQStealthImage(shot.dataUrl, x, y, w, h, window.innerWidth, window.innerHeight)
              .then((crop) => { if (crop) slices.push(crop); step(); })
              .catch(finish);
          });
        }, 650);
      };
      step();
    });
  }

  function cropNQStealthImage(dataUrl, x, y, w, h, viewportWidth, viewportHeight) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const vw     = viewportWidth  || img.naturalWidth;
        const vh     = viewportHeight || img.naturalHeight;
        const scaleX = img.naturalWidth  / vw;
        const scaleY = img.naturalHeight / vh;
        const out    = document.createElement('canvas');
        out.width    = Math.round(w * scaleX);
        out.height   = Math.round(h * scaleY);
        out.getContext('2d').drawImage(
          img, x * scaleX, y * scaleY, out.width, out.height,
          0, 0, out.width, out.height
        );
        resolve(out.toDataURL('image/png'));
      };
      img.src = dataUrl;
    });
  }

  // ── Stealth selection overlay (New Quizzes rendered in the main page) ───────
  function showNQStealthOverlay(fullDataUrl, onSelect, onCancel) {
    document.getElementById('answerly-nq-stealth-overlay')?.remove();
    injectStyles();

    const overlay = document.createElement('div');
    overlay.id = 'answerly-nq-stealth-overlay';

    // Device-resolution backing store so the capture (taken at devicePixelRatio)
    // renders 1:1; the context is scaled so all coordinates stay in CSS pixels.
    const canvas = document.createElement('canvas');
    const dpr = window.devicePixelRatio || 1;
    const W = window.innerWidth, H = window.innerHeight;
    canvas.width  = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width  = W + 'px';
    canvas.style.height = H + 'px';
    overlay.appendChild(canvas);

    const hint = document.createElement('div');
    hint.id = 'answerly-nq-stealth-hint';
    hint.textContent = 'Drag to select area  •  Esc to cancel';
    overlay.appendChild(hint);
    document.body.appendChild(overlay);

    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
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

  // ── Camera capture flow ────────────────────────────────────────────────────
  // New Quizzes now renders in the main Canvas page, so the overlay is drawn
  // right here. The parent-frame relay below exists only for a quiz still
  // hosted in the quiz-lti iframe, where position:fixed is clipped to the
  // iframe; quizSolver.js accepts that relay from the quiz-lti origin only,
  // which is why the relay alone did nothing at all on a native New Quiz.
  function doCameraCapture(camBtn, qEl, questionText, skipOrdering) {
    // A dropped callback must never leave this button locked for good.
    const watchdog = setTimeout(() => { camBtn.dataset.busy = ''; }, 90000);
    const done = () => { clearTimeout(watchdog); camBtn.dataset.busy = ''; };

    // An Ordering question has nothing a screenshot can add: its choices are
    // plain text in the DOM, and the answer is a sequence rather than something
    // to write into a box. Capturing it was the path that ended in silence, so
    // solve it off the page instead and move the list.
    if (!skipOrdering && nqOrderingItems(qEl).length >= 2) {
      solveNQOrdering(qEl, questionText, async (orderedTexts, resp, unsupported, upLabel) => {
        // Draggable rows, but not an up/down list — go and take the screenshot
        // after all. Still holding the button busy, so no second watchdog.
        if (unsupported) { clearTimeout(watchdog); doCameraCapture(camBtn, qEl, questionText, true); return; }
        done();
        if (!orderedTexts) return;
        const { placed } = await nqApplyOrder(qEl, orderedTexts, upLabel);
        reportOutcome(resp, placed, placed ? undefined : 'ordering: the list did not reach the answer order');
        if (placed) {
          camBtn.dataset.opened = 'true';
          const solveBtn = qEl.querySelector(`.answerly-nq-btn.${INJECTED}:not(.answerly-nq-cam-btn)`);
          if (solveBtn) solveBtn.dataset.opened = 'true';
        } else {
          showNQOrderingToast(orderedTexts);
        }
      });
      return;
    }

    sendSolve({ type: 'CAPTURE_SCREENSHOT' }, (captResp) => {
      if (chrome.runtime.lastError || !captResp || captResp.error) { done(); return; }

      const onRegion = ({ x, y, w, h, viewportWidth, viewportHeight }) => {
        cropNQStealthImage(captResp.dataUrl, x, y, w, h, viewportWidth, viewportHeight)
          .then(solveCropped, done);
      };

      if (window.top === window.self) {
        showNQStealthOverlay(
          captResp.dataUrl,
          (r) => onRegion({ ...r, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }),
          done
        );
        return;
      }

      window.parent.postMessage({
        type:   'ANSWERLY_NQ_SHOW_OVERLAY',
        dataUrl: captResp.dataUrl,
      }, '*');
      function onParentMsg(e) {
        if (!e.data) return;
        if (e.data.type === 'ANSWERLY_NQ_REGION_SELECTED') {
          window.removeEventListener('message', onParentMsg);
          onRegion(e.data);
        } else if (e.data.type === 'ANSWERLY_NQ_REGION_CANCELLED') {
          window.removeEventListener('message', onParentMsg);
          done();
        }
      }
      window.addEventListener('message', onParentMsg);
    });

    function solveCropped(cropped) {
      captureNQOverflowSlices(qEl, 2).then(async (extras) => {
      // A combobox shows "choose your answer..." until it is opened, so its
      // choices are in NO screenshot — not the crop, not the overflow slices.
      // Without harvesting them the model is being asked to pick from a list it
      // cannot see, and any answer it invents will fail to match an option.
      // Harvested AFTER the extra captures so an open menu never lands in one.
      let comboRows = [];
      try { if (nqComboEls(qEl).length) comboRows = await nqHarvestCombos(qEl); } catch { comboRows = []; }
      const optionsNote = comboRows.length
        ? ' The dropdowns on this question accept only these options: '
          + Array.from(new Set([].concat(...comboRows.map(r => r.options)))).slice(0, 40).join(', ')
          + '. Use these exact words, one per dropdown, top to bottom.'
        : dropdownOptionsNote(qEl);
      const payload = { type: 'SOLVE_SCREENSHOT_STEALTH', marks: readMarks(qEl), image: cropped, questionText: (questionText.slice(0, 200) + optionsNote).slice(0, 900) };
      if (extras.length) payload.images = [cropped].concat(extras);
      sendSolve(
        payload,
        async (r) => {
          done();
          if (chrome.runtime.lastError || !r || r.error) return;

          const answerLetter = (r.answer || '').toLowerCase().trim();
          let   answerText   = (r.answerText || '').trim();

          if (/^\s*\{.*"answer"\s*:/.test(answerText)) answerText = '';
          if (answerText && questionText) {
            const atN = answerText.toLowerCase().replace(/\s+/g,' ').trim();
            const qtN = questionText.toLowerCase().replace(/\s+/g,' ').trim();
            if (qtN.length > 20 && atN.slice(0,60) === qtN.slice(0,60)) answerText = '';
          }
          // Essay fallback, mirroring quizSolver.js. A screenshot of an essay
          // question comes back with nothing selectable; if the question has a
          // rich-text editor, solve it as text and write the answer into that
          // editor rather than dropping the solve on the floor.
          if (!answerText && !answerLetter) {
            const richIframes = Array.from(qEl.querySelectorAll('iframe')).filter(fr => {
              try { const d = fr.contentDocument || fr.contentWindow?.document; return !!(d?.body); }
              catch { return false; }
            });
            if (richIframes.length) {
              sendSolve(
                { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options: [], isMultiSelect: false },
                (r2) => {
                  if (!chrome.runtime.lastError && r2 && !r2.error && r2.answer) {
                    try {
                      const doc = richIframes[0].contentDocument || richIframes[0].contentWindow?.document;
                      if (doc?.body) {
                        doc.body.focus();
                        if (gradualFillEnabled) {
                          gradualFill(doc.body, r2.answer, () => {
                            camBtn.dataset.opened = 'true';
                          });
                        } else {
                          doc.body.innerText = r2.answer;
                          ['input', 'change'].forEach(t =>
                            doc.body.dispatchEvent(new Event(t, { bubbles: true })));
                          camBtn.dataset.opened = 'true';
                        }
                      }
                    } catch { /* cross-origin iframe */ }
                  }
                }
              );
            }
            return;
          }

          const { inputOptionPairs, textInputEls, dropdownRows } = extractNQData(qEl);
          const textParts = answerText
            ? answerText.split('|').map(p => p.trim()).filter(Boolean)
            : [];

          let matched = false;
          // Dropdowns and matching. The stealth prompt returns one answer per
          // dropdown, top to bottom, joined by " | ". This path never handled
          // <select> at all, so every dropdown and matching question came back
          // correctly answered and was then left blank (0/6 in testing, while
          // quizSolver.js fills the same questions). Mirrors that engine: one part
          // per dropdown when the counts agree, otherwise each part is tried
          // against the dropdowns still empty.
          // Comboboxes when the page has them, selects otherwise. Already
          // harvested above, so this does not reopen anything.
          const answerRows = comboRows.length ? comboRows : dropdownRows;
          if (answerRows.length > 0 && textParts.length > 0) {
            let set = 0;
            if (textParts.length === answerRows.length) {
              // Sequential: only one listbox can be open at a time, so setting
              // these in parallel would have each one dismiss the last.
              for (let i = 0; i < answerRows.length; i++) {
                if (await setNQRowAnswer(answerRows[i], textParts[i], qEl)) set++;
              }
            } else {
              // Counts disagree — usually rows that ran off the bottom of the
              // capture. Each part claims at most one row that actually offers
              // it, so rows we have no answer for stay blank rather than
              // getting a confident duplicate.
              const claimed = new Set();
              for (const part of textParts) {
                const row = answerRows.find(r => !claimed.has(r) && nqRowIsEmpty(r) &&
                  r.options.some(o => o.trim().toLowerCase() === part.toLowerCase()));
                if (row && await setNQRowAnswer(row, part, qEl)) { claimed.add(row); set++; }
              }
            }
            matched = set > 0;
          }
          const matchParts = textParts.map(answerHeadline);
          if (!matched && textParts.length > 0) matched = autoSelectNQAnswer(qEl, matchParts.join(', '), inputOptionPairs, matchParts);
          if (!matched && answerLetter && /^[a-h](,\s*[a-h])*$/.test(answerLetter))
            matched = autoSelectNQAnswer(qEl, answerLetter, inputOptionPairs);
          // Every part, not just the first: with two or more blanks only box 1
          // was ever filled ("Au" typed, "Fe" dropped).
          if (!matched && textParts.length > 0 && textInputEls.length > 0)
            matched = autoFillNQText(textInputEls, textParts.join('; '), textParts, qEl);
          // Essay / long-answer, the last resort. quizSolver.js has had this
          // block for ages and New Quizzes never did, which is the whole bug:
          // an essay here has no radio, no <select> and no <input> or
          // <textarea> — New Quizzes renders its answer box as a rich-text
          // editor in an iframe (or a contenteditable div), so extractNQData
          // finds nothing fillable and every path above misses.
          //
          // The empty-answer essay branch further up does write to an iframe,
          // but it is gated on the model returning NOTHING. For an essay the
          // model returns a full paragraph in answerText, so that gate never
          // opens and a perfectly good answer was dropped on the floor with no
          // error shown. A student sees the capture happen and the box stay
          // blank, which reads as the extension being broken.
          //
          // Reported from a real New Quizzes attempt at canvas.sfu.ca on
          // 2026-10-07: eight consecutive screenshot solves, all ok=true with
          // full paragraph answers in the solve log, nothing written to the
          // page.
          if (!matched && textParts.length > 0) {
            // The stealth prompt asks for plain text, but answers do come back
            // with **markdown bold** around the headline figure; writing the
            // asterisks into an essay box is visibly not something a student
            // typed.
            const essay = textParts[0].replace(/\*\*/g, '').trim();
            const writeInto = (el) => {
              el.focus();
              if (gradualFillEnabled) {
                gradualFill(el, essay);
              } else {
                el.innerText = essay;
                ['input', 'change'].forEach(t => el.dispatchEvent(new Event(t, { bubbles: true })));
              }
            };
            // Two passes, strict then loose. An editor's body really is
            // editable, so preferring that avoids writing an essay into some
            // unrelated same-origin iframe that happens to sit in the question.
            // The loose pass is kept because requiring body.isContentEditable
            // outright would regress any editor that marks an inner node
            // instead, and a question with one iframe is overwhelmingly an
            // editor. Cross-origin frames throw on access and are skipped.
            const frames = Array.from(qEl.querySelectorAll('iframe'));
            const tryFrames = (strict) => {
              for (const fr of frames) {
                try {
                  const doc = fr.contentDocument || fr.contentWindow?.document;
                  if (!doc?.body) continue;
                  if (strict && !(doc.body.isContentEditable || doc.designMode === 'on')) continue;
                  writeInto(doc.body); matched = true; return;
                } catch { /* cross-origin iframe — skip */ }
              }
            };
            // Order is deliberate, strongest evidence of a real answer box
            // first:
            //  1. an iframe whose body is actually editable — a rich-text
            //     editor and nothing else looks like this;
            //  2. a contenteditable element, which is what a newer editor uses
            //     when it does not wrap itself in an iframe;
            //  3. any same-origin iframe at all.
            // Step 3 is the behaviour quizSolver.js has always had and is kept
            // so no editor that worked before stops working. It goes last
            // because an embedded same-origin frame that is NOT an editor would
            // otherwise beat a genuine contenteditable box and the answer would
            // land somewhere invisible.
            tryFrames(true);
            if (!matched) {
              const ce = qEl.querySelector('[contenteditable="true"], [contenteditable=""]');
              if (ce) { try { writeInto(ce); matched = true; } catch {} }
            }
            if (!matched) tryFrames(false);
          }
          // Nothing on the page could take the answer. Until now this returned
          // in silence, which is indistinguishable from the extension being
          // broken — the exact report that came in on 2026-10-07 for essays.
          // Essays are fixed; the drag-and-drop types genuinely cannot be
          // filled, so say so and hand over the answer rather than swallowing
          // a solve the student has already paid for.
          if (!matched && answerText) {
            const typeLabel = (() => {
              try { return extractNQData(qEl).questionType || ''; } catch { return ''; }
            })();
            showNQScreenshotToast({
              answer: answerText,
              label: typeLabel ? typeLabel + ' question' : 'This question',
            });
          }
          if (matched) {
            camBtn.dataset.opened = 'true';
            // Solve All skips a question only when its ? button is marked done;
            // without this it re-answered the question the camera just filled.
            const solveBtn = qEl.querySelector(`.answerly-nq-btn.${INJECTED}:not(.answerly-nq-cam-btn)`);
            if (solveBtn) solveBtn.dataset.opened = 'true';
          }
        }
      );
      });
    }
  }

  // ── Question identity ──────────────────────────────────────────────────────
  // One-question-at-a-time quizzes (answer → Next → answer) can REUSE the same
  // sdk-item-wrapper node for the next question instead of replacing it. When
  // they do, our button survives but is bound to the previous question's text
  // and carries its stale dataset.opened, so Solve All skips the new question
  // and the camera sends the old stem. Both inject paths dedup on "does a button
  // already exist here?", which is blind to that swap. Stamp each button with a
  // signature of the question it was built for; when the wrapper's live content
  // no longer matches, the buttons are torn down and rebuilt for the new one.
  function nqStemSig(qEl) {
    const sc = qEl.querySelector('div[tabindex="-1"] .user_content.enhanced') ||
               qEl.querySelector('.user_content.enhanced');
    const stem = (sc ? (sc.innerText || sc.textContent || '') : '')
      .replace(/\s+/g, ' ').trim().slice(0, 160).toLowerCase();
    const pos = (qEl.querySelector('[data-automation="sdk-position-box-text"]')?.textContent || '')
      .replace(/\s+/g, ' ').trim();
    return pos + '|' + stem;
  }

  function nqClearInjected(qEl) {
    qEl.querySelectorAll(`.${INJECTED}, .answerly-nq-card`).forEach(el => el.remove());
  }

  // Returns true when this wrapper already carries buttons for the CURRENT
  // question (skip it); false when it has none or they belong to a previous
  // question — in the latter case the stale ones are removed first so the caller
  // re-injects fresh.
  function nqUpToDate(qEl, sig) {
    const existing = qEl.querySelector(`.answerly-nq-btn.${INJECTED}`);
    if (!existing) return false;
    if (existing.dataset.qsig === sig) return true;
    nqClearInjected(qEl);
    return false;
  }

  // ── Camera-only injection (screenshot stealth without quiz solver) ──────────
  function injectCameraOnlyButtons() {
    if (!screenshotStealthActive) return;
    injectStyles();
    const questions = findNQQuestions();
    questions.forEach(qEl => {
      const sig = nqStemSig(qEl);
      if (nqUpToDate(qEl, sig)) return;
      const stemContainer = qEl.querySelector('div[tabindex="-1"]');
      const stemContent   = stemContainer
        ? stemContainer.querySelector('.user_content.enhanced')
        : qEl.querySelector('.user_content.enhanced');
      const questionText = nqStemOrFallback(qEl, nqStemWithoutSelectOptions(stemContent) || nqStemText(stemContent));
      if (!questionText) return;

      const camBtn = document.createElement('button');
      camBtn.type      = 'button';
      camBtn.className = `answerly-nq-btn answerly-invisible answerly-nq-cam-btn answerly-nq-cam-only ${INJECTED}`;
      camBtn.title     = '';
      camBtn.dataset.qsig = sig;
      camBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`;
      placeNQButton(qEl, camBtn, 'camera');

      camBtn.addEventListener('mouseenter', () => {
        document.getElementById('answerly-nq-stealth-tip')?.remove();
        const tip = document.createElement('div');
        tip.id = 'answerly-nq-stealth-tip';
        tip.className = 'answerly-nq-cam-tooltip';
        tip.textContent = '📸 Screenshot';
        document.body.appendChild(tip);
        const r = camBtn.getBoundingClientRect();
        tip.style.left = r.left + 'px';
        tip.style.top  = (r.top - 26) + 'px';
      });
      camBtn.addEventListener('mouseleave', () => {
        document.getElementById('answerly-nq-stealth-tip')?.remove();
      });
      camBtn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        if (camBtn.dataset.busy) return;
        camBtn.dataset.busy = 'true';
        doCameraCapture(camBtn, qEl, questionText);
      });
    });
  }

  // ── Put the buttons right after "1 point", the way Classic does ─────────────
  // Classic appends its buttons into the question header, so they sit just after
  // the points label. New Quizzes cannot be done the same way, and the reason is
  // the whole story of why this took several attempts: the header row is NOT
  // inside sdk-item-wrapper. Measured on the real take page, the structure is
  //
  //   [sdk-take-item-question]
  //     section  (header row: position box, type label, points label)
  //     [sdk-item-wrapper]   <- the question we inject into
  //
  // Every lookup in this file - idempotency (nqUpToDate), the stale-mode repair,
  // teardown, the camera guard - finds our buttons through the wrapper. Moving the
  // buttons INTO the header puts them outside every one of those lookups, which
  // is how earlier attempts ended up with duplicated or orphaned buttons.
  //
  // So the buttons stay children of the wrapper, and are positioned over the
  // header row instead. Nothing up the chain clips (all overflow:visible, no
  // transforms, measured), so a negative top is safe. The offset is measured
  // from the live rects every pass rather than hardcoded, because the type label
  // and points text vary per question and the page reflows on resize.
  //
  // Order and spacing match Classic exactly: 8px gap, camera, 8px gap, "?".
  // If the header cannot be found - another layout, a shared stimulus, a page
  // still rendering - it falls back to the old pinned corner, so the worst case
  // is precisely the behaviour that shipped before this.
  const NQ_BTN_SLOTS = { trigger: 8, camera: 36 };   // fallback: px from the right edge
  const NQ_BTN_SIZE = 26;
  const NQ_BTN_GAP  = 8;

  // ── What this question is worth ─────────────────────────────────────────────
  // Same purpose as the Classic reader: Canvas shows the mark value outside the
  // question text, so without it every open-ended answer came back one length.
  //
  // New Quizzes differs in WHERE it lives. As the comment on nqHeaderAnchor
  // below sets out, the header row is NOT inside sdk-item-wrapper - it is a
  // sibling, under sdk-take-item-question. So this walks UP to the item and
  // then picks the points label from outside the wrapper, the same way the
  // button anchor does, and reuses that selector.
  //
  // Falls back to any "N points" text in the header, because the label's exact
  // wording is React-rendered and not pinned down here the way the Classic
  // markup was measured. Anything uncertain returns null, which leaves the
  // backend's wording-based rules in charge exactly as before.
  function readMarks(qEl) {
    try {
      if (!qEl) return null;
      const sane = v => (Number.isFinite(v) && v > 0 && v <= 200) ? v : null;
      const item = qEl.closest('[data-automation="sdk-take-item-question"]');
      if (!item) return null;
      const pick = sel => Array.from(item.querySelectorAll(sel)).find(el => !qEl.contains(el));
      const label = pick('[data-automation="sdk-points-possible-div"]');
      const texts = [];
      if (label) texts.push(label.innerText || '');
      const head = Array.from(item.children).find(el => !qEl.contains(el) && !el.contains(qEl));
      if (head) texts.push(head.innerText || '');
      for (const t of texts) {
        const clean = String(t).replace(/,/g, '');
        // "3 / 5 points" on a review page: the mark it is WORTH is the last one.
        const m = clean.match(/(\d+(?:\.\d+)?)\s*(?:pts?|points?)\b/i);
        if (m) { const v = sane(parseFloat(m[1])); if (v) return v; }
        const nums = clean.match(/\d+(?:\.\d+)?/g);
        if (label && texts[0] === t && nums && nums.length) {
          const v = sane(parseFloat(nums[nums.length - 1]));
          if (v) return v;
        }
      }
      return null;
    } catch { return null; }
  }

  // Where this question's header row ends, relative to qEl, or null.
  function nqHeaderAnchor(qEl) {
    try {
      const item = qEl.closest('[data-automation="sdk-take-item-question"]');
      if (!item) return null;
      // Scoped to THIS question's header, and never anything inside the wrapper.
      const pick = sel => Array.from(item.querySelectorAll(sel)).find(el => !qEl.contains(el));
      const anchor = pick('[data-automation="sdk-points-possible-div"]') ||
                     pick('[data-automation="sdk-interaction-type-name-div"]') ||
                     pick('[data-automation="sdk-position-box-text"]');
      if (!anchor) return null;
      const a = anchor.getBoundingClientRect();
      const q = qEl.getBoundingClientRect();
      // Not laid out yet (React mid-render, display:none): try again next pass.
      if (!a.width || !a.height || !q.width) return null;
      return { left: a.right - q.left, midY: (a.top + a.height / 2) - q.top };
    } catch { return null; }
  }

  function setPx(el, prop, value) {
    // Only write when it changes, so a pass that finds everything in place does
    // no DOM work at all.
    if (el.style.getPropertyValue(prop) !== value) el.style.setProperty(prop, value, 'important');
  }

  function layoutNQButtons(qEl) {
    const btns = Array.from(qEl.children).filter(el => el.classList && el.classList.contains('answerly-nq-btn'));
    if (!btns.length) return;
    // Classic's order: camera first, then the ? trigger.
    btns.sort((x, y) => (x.classList.contains('answerly-nq-cam-btn') ? 0 : 1) -
                        (y.classList.contains('answerly-nq-cam-btn') ? 0 : 1));
    const anc = nqHeaderAnchor(qEl);
    btns.forEach((b, i) => {
      if (anc) {
        setPx(b, 'left',  Math.round(anc.left + NQ_BTN_GAP + i * (NQ_BTN_SIZE + NQ_BTN_GAP)) + 'px');
        setPx(b, 'top',   Math.round(anc.midY - NQ_BTN_SIZE / 2) + 'px');
        setPx(b, 'right', 'auto');
      } else {
        const slot = b.classList.contains('answerly-nq-cam-btn') ? 'camera' : 'trigger';
        setPx(b, 'left',  'auto');
        setPx(b, 'top',   '8px');
        setPx(b, 'right', NQ_BTN_SLOTS[slot] + 'px');
      }
    });
  }

  function layoutAllNQButtons() {
    try { findNQQuestions().forEach(layoutNQButtons); } catch { /* page mid-render */ }
  }

  function placeNQButton(qEl, btn, slot) {
    try {
      // A positioned ancestor is required for the offsets. position: relative
      // does not move qEl, so this cannot disturb the Canvas layout.
      if (getComputedStyle(qEl).position === 'static') {
        qEl.style.setProperty('position', 'relative', 'important');
      }
    } catch { /* detached node - appendChild below still works */ }
    btn.style.setProperty('position', 'absolute', 'important');
    // The shared .answerly-nq-btn rule carries margin-left for inline layout,
    // which would shift a positioned button off its spot.
    btn.style.setProperty('margin', '0', 'important');
    btn.style.setProperty('z-index', '2147483000', 'important');
    btn.dataset.nqSlot = slot;
    qEl.appendChild(btn);
    layoutNQButtons(qEl);
  }

  // ── Inject buttons ─────────────────────────────────────────────────────────
  function injectButtons() {
    const questions = findNQQuestions();

    questions.forEach(qEl => {
      const sig = nqStemSig(qEl);
      if (nqUpToDate(qEl, sig)) return; // already built for THIS question

      const { questionText: rawStem, questionType, options, inputOptionPairs, textInputEls, dropdownRows, comboEls } = extractNQData(qEl);
      const questionText = nqStemOrFallback(qEl, rawStem);
      if (!questionText) return;

      const accent         = theme.accentColor || DEFAULT_THEME.accentColor;
      const hasChoices     = inputOptionPairs.length > 0;
      // Either shape counts. On native New Quizzes it is always the combobox
      // one; the select branch is kept for anything still serving the older
      // markup.
      const hasDropdowns   = dropdownRows.length > 0 || comboEls.length > 0;
      const isFillInBlank  = textInputEls.length > 0 && !hasChoices && !hasDropdowns;
      // Maths whose fractions and exponents did not survive extraction is not a
      // question we can answer, however ordinary its inputs look. Treated the
      // same way as an essay: routed to the screenshot tool, which reads the
      // rendered equation rather than a flattened string.
      const mathLossy      = nqMathIsLossy(qEl);
      // A picture question, or one that says "refer to the figure", cannot be
      // answered from its text either — same treatment as lossy maths.
      const needsShot      = nqNeedsScreenshotFor(qEl, questionText);
      const needsEars      = nqNeedsHearing(qEl, questionText);
      // Ordering. Its rows are drag-and-drop, so hasChoices, hasDropdowns and
      // isFillInBlank are all false and it used to fall straight through to
      // isFreeText and be written off as unanswerable. It outranks needsShot:
      // the choices are text in the DOM whatever the stem is made of. It does
      // not outrank needsEars — nothing here can listen to a recording.
      const orderingItems  = needsEars ? [] : nqOrderingItems(qEl);
      const isOrdering     = orderingItems.length >= 2;
      const isFreeText     = !isOrdering &&
                             ((!hasChoices && !hasDropdowns && !isFillInBlank) || needsShot || needsEars);
      const showCamBtn     = screenshotStealthActive;

      // Everything with no input we can drive lands in the isFreeText branch —
      // essays, but also the New Quizzes drag-and-drop types (Categorization
      // and Hot Spot; Ordering has its own branch). Calling those
      // "Essay question" was misleading, so
      // name the real type using the label New Quizzes already prints in the
      // question header. Falls back to neutral wording if that label is missing.
      // Kept to a bare noun phrase ("Categorization question") so it reads
      // correctly in both places it appears: the normal-mode card and the
      // stealth toast, which wrap it in different sentences.
      const unsupportedLabel = needsEars
        ? 'This question'
        : mathLossy
        ? 'Equation question'
        : (needsShot && (hasChoices || hasDropdowns || isFillInBlank)
            // It has inputs we could drive — the blocker is the picture, not the
            // question type, so say so rather than calling it an essay.
            ? 'Image-based question'
            // Native New Quizzes prints NO question-type label at all: measured
            // 2026-10-08, the item wrapper carries no nested data-automation
            // attributes and sdk-interaction-type-name-div does not exist, so
            // questionType is always ''. The old fallback turned that into
            // "Essay question" for EVERY unsupported question, which is exactly
            // the mislabelling this block was written to avoid — an Ordering
            // question was being announced as an essay. Say nothing specific
            // when the page tells us nothing.
            : (!questionType
                ? 'This question'
                : (/essay/i.test(questionType)
                    ? 'Essay question'
                    : `${questionType} question`)));

      // ── ? trigger button ──────────────────────────────────────────────────
      const btn = document.createElement('button');
      btn.type      = 'button';
      btn.className = `answerly-nq-btn ${INJECTED}`;
      btn.title     = 'Answerly AI — hint & answer';
      btn.dataset.qsig = sig;
      btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
      btn.style.setProperty('background',  accent, 'important');
      btn.style.setProperty('box-shadow', `0 2px 8px ${accent}88`, 'important');
      if (stealthHidden) btn.classList.add('answerly-invisible');
      placeNQButton(qEl, btn, 'trigger');

      if (stealthHidden) {
        // ── STEALTH / AUTO-SELECT MODE ───────────────────────────────────────
        // Hover tooltip — same dark label as the camera button
        btn.addEventListener('mouseenter', () => {
          document.getElementById('answerly-nq-stealth-tip')?.remove();
          const tip = document.createElement('div');
          tip.id          = 'answerly-nq-stealth-tip';
          tip.className   = 'answerly-nq-cam-tooltip';
          tip.textContent = '🤫 Auto-Select';
          document.body.appendChild(tip);
          const r = btn.getBoundingClientRect();
          tip.style.left = r.left + 'px';
          tip.style.top  = (r.top - 26) + 'px';
        });
        btn.addEventListener('mouseleave', () => {
          document.getElementById('answerly-nq-stealth-tip')?.remove();
        });

        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (btn.dataset.done) return;
          btn.dataset.done = 'true';

          if (isOrdering) {
            solveNQOrdering(qEl, questionText, async (orderedTexts, resp, unsupported, upLabel) => {
              btn.dataset.done = '';            // every exit below allows a retry
              if (unsupported) { showNQScreenshotToast({ label: unsupportedLabel }); return; }
              if (!orderedTexts) return;
              const { placed } = await nqApplyOrder(qEl, orderedTexts, upLabel);
              reportOutcome(resp, placed, placed ? undefined : 'ordering: the list did not reach the answer order');
              if (placed) btn.dataset.opened = 'true';
              else        showNQOrderingToast(orderedTexts);
            });
            return;
          }

          if (isFreeText) {
            // Nothing here can be auto-filled (essay, or a drag-and-drop type
            // like Categorization / Hot Spot — Ordering is handled above). Say
            // so in the dim toast instead of failing silently: a click that
            // does nothing at all reads as the extension being broken.
            showNQScreenshotToast({ label: unsupportedLabel, audio: needsEars });
            btn.dataset.done = '';   // allow another click
            return;
          }

          if (hasDropdowns) {
            // Rows are resolved at click time, not at injection time: reading a
            // combobox's choices means opening it, and doing that on every
            // question as the page loads would pop menus open under the
            // student's cursor.
            nqAnswerRows(qEl).then((rows) => {
              if (!rows.length) { btn.dataset.done = ''; return; }
              solveNQDropdowns(questionText, rows, (filled) => {
                if (filled) btn.dataset.opened = 'true';
                else        btn.dataset.done   = '';   // allow retry
              });
            }).catch(() => { btn.dataset.done = ''; });
            return;
          }

          if (isFillInBlank) {
            sendSolve(
              { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options: [], isMultiSelect: false,
                blankCount: textInputEls.length },
              (resp) => {
                if (!chrome.runtime.lastError && resp && !resp.error) {
                  const filled = autoFillNQText(textInputEls, resp.answer, resp.answerParts);
                  reportOutcome(resp, filled, filled ? undefined : 'fill-in-blank: no input filled');
                  // Gated on the answer actually landing, like every sibling
                  // path. Ungated, a blank that failed to fill still counted as
                  // done, so Solve All's retry pass skipped it: the answer sat
                  // in the solve log while the page stayed empty.
                  if (filled) btn.dataset.opened = 'true';
                  else        btn.dataset.done   = '';   // allow retry
                } else {
                  btn.dataset.done = '';
                }
              }
            );
            return;
          }

          const isMultiSelect = inputOptionPairs[0]?.input.type === 'checkbox';
          sendSolve(
            { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options, isMultiSelect },
            (resp) => {
              if (!chrome.runtime.lastError && resp && !resp.error) {
                const matched = autoSelectNQAnswer(qEl, resp.answer, inputOptionPairs, resp.answerParts, resp.answerIndexes);
                reportOutcome(resp, matched, matched ? undefined : 'no option matched the answer');
                if (matched) btn.dataset.opened = 'true';
                else         btn.dataset.done   = ''; // allow retry
              } else {
                btn.dataset.done = '';
              }
            }
          );
        });

      } else {
        // ── NORMAL MODE: card with hint + answer ──────────────────────────────
        const card = document.createElement('div');
        card.className    = `answerly-nq-card ${INJECTED}`;
        card.style.display = 'none';
        card.style.setProperty('background',   theme.cardBg,          'important');
        card.style.setProperty('border-color', theme.cardBorder,       'important');
        card.style.setProperty('opacity',      theme.opacity / 100,    'important');
        card.innerHTML = `
          <div class="answerly-nq-badge" style="color:${accent}!important">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
            Answerly AI
          </div>
          <div class="answerly-nq-hint-area">
            ${isFreeText
              ? `<div class="answerly-nq-hint-row" style="color:#a090f0!important;">
                   📸 ${esc(unsupportedLabel)} — use the <strong style="color:#fff!important;">Screenshot Tool</strong> for AI assistance.
                 </div>`
              : `<div class="answerly-nq-loading"><div class="answerly-nq-spinner"></div>Thinking…</div>`
            }
          </div>`;

        // Insert card at the bottom of the question wrapper so it's always visible
        qEl.appendChild(card);

        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const isOpen = card.style.display !== 'none';
          card.style.display = isOpen ? 'none' : 'block';

          if (!isOpen && !card.dataset.loaded && !isFreeText) {
            card.dataset.loaded = 'true';
            btn.dataset.opened  = 'true';

            if (isOrdering) {
              // The card goes up first and the list is moved after it, so the
              // student still has the sequence in front of them if a move is
              // refused. Same shape as the dropdown and fill-in-blank branches
              // below, which also fill the page in normal mode — it is only
              // multiple choice that normal mode leaves unticked.
              solveNQOrdering(qEl, questionText, async (orderedTexts, resp, unsupported, upLabel) => {
                if (unsupported) {
                  return renderNQError(card, unsupportedLabel + ' can\u2019t be filled in automatically \u2014 use the Screenshot Tool.');
                }
                if (!orderedTexts) {
                  card.dataset.loaded = '';     // allow a retry click
                  return renderNQError(card, (resp && resp.error) || 'Failed to solve \u2014 click to retry.', resp && resp.limitReached);
                }
                const parts = orderedTexts.map((t, i) => (i + 1) + '. ' + t);
                renderNQResult(card, (resp && resp.hint) || '', parts.join('\n'), parts, []);
                const { placed } = await nqApplyOrder(qEl, orderedTexts, upLabel);
                reportOutcome(resp, placed, placed ? undefined : 'ordering: the list did not reach the answer order');
              });
            } else if (hasDropdowns) {
              solveNQDropdowns(questionText, dropdownRows, (filled, results) => {
                if (!results.length) return renderNQError(card, 'Failed to solve — click to retry.');
                const parts = results.map(r => r.label ? `${r.label} → ${r.answer}` : r.answer);
                renderNQResult(card, '', parts.join('\n'), parts, []);
              });
            } else if (isFillInBlank) {
              sendSolve(
                { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options: [], isMultiSelect: false,
                  blankCount: textInputEls.length },
                (resp) => {
                  if (chrome.runtime.lastError || !resp) return renderNQError(card, 'Extension error — try reloading.');
                  if (resp.error) return renderNQError(card, resp.error, resp.limitReached);
                  renderNQResult(card, resp.hint, resp.answer, resp.answerParts, options);
                  reportOutcome(resp, autoFillNQText(textInputEls, resp.answer, resp.answerParts));
                }
              );
            } else {
              const isMultiSelect = inputOptionPairs[0]?.input.type === 'checkbox';
              fetchNQAnswer(card, questionText, options, isMultiSelect, readMarks(qEl));
            }
          }
        });
      }

      // ── Camera button (screenshot stealth) ────────────────────────────────
      if (showCamBtn) {
        const camBtn = document.createElement('button');
        camBtn.type      = 'button';
        camBtn.className = `answerly-nq-btn answerly-invisible answerly-nq-cam-btn ${INJECTED}`;
        camBtn.title     = '';
        camBtn.dataset.qsig = sig;
        camBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`;
        placeNQButton(qEl, camBtn, 'camera');

        camBtn.addEventListener('mouseenter', () => {
          document.getElementById('answerly-nq-stealth-tip')?.remove();
          const tip = document.createElement('div');
          tip.id = 'answerly-nq-stealth-tip';
          tip.className = 'answerly-nq-cam-tooltip';
          tip.textContent = '📸 Screenshot';
          document.body.appendChild(tip);
          const r = camBtn.getBoundingClientRect();
          tip.style.left = r.left + 'px';
          tip.style.top  = (r.top - 26) + 'px';
        });
        camBtn.addEventListener('mouseleave', () => {
          document.getElementById('answerly-nq-stealth-tip')?.remove();
        });
        camBtn.addEventListener('click', (e) => {
          e.preventDefault(); e.stopPropagation();
          if (camBtn.dataset.busy) return;
          camBtn.dataset.busy = 'true';
          doCameraCapture(camBtn, qEl, questionText);
        });
      }
    });
  }

  // ── API call ───────────────────────────────────────────────────────────────
  function fetchNQAnswer(card, questionText, options, isMultiSelect, marks) {
    sendSolve(
      { type: 'SOLVE_QUESTION', marks, question: questionText, options, isMultiSelect: !!isMultiSelect },
      (resp) => {
        if (chrome.runtime.lastError || !resp) return renderNQError(card, 'Extension error — try reloading.');
        if (resp.error) return renderNQError(card, resp.error, resp.limitReached);
        renderNQResult(card, resp.hint, resp.answer, resp.answerParts, options);
      }
    );
  }

  function renderNQResult(card, hint, answer, answerParts, options) {
    // The backend defends `hint` with `|| ''` but not `answer`, so a reply the
    // model failed to parse arrives as 200 with no error and no answer. That
    // used to reach answer.toLowerCase() below and throw, leaving the card
    // spinning forever — which reads to a student as the extension being
    // broken rather than as one solve that did not land. Say so and let them
    // retry instead.
    if ((answer === undefined || answer === null || answer === '') &&
        !(Array.isArray(answerParts) && answerParts.length)) {
      return renderNQError(card, 'No answer came back — try again.');
    }
    answer = answer == null ? '' : String(answer);
    const accent = theme.accentColor || DEFAULT_THEME.accentColor;
    const area   = card.querySelector('.answerly-nq-hint-area');
    area.innerHTML = `
      <div class="answerly-nq-hint-row" style="color:${theme.hintColor}!important">
        <span class="answerly-nq-hint-lbl" style="color:${theme.hintColor}!important">Hint: </span>${esc(hint)}
      </div>
      <button type="button" class="answerly-nq-reveal" data-open="false" style="color:${theme.buttonColor || DEFAULT_THEME.buttonColor}!important;border-color:${theme.buttonColor || DEFAULT_THEME.buttonColor}!important">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
        Show Answer
      </button>`;

    area.querySelector('.answerly-nq-reveal').addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const open = this.dataset.open === 'true';
      area.querySelector('.answerly-nq-answer-row')?.remove();

      if (open) {
        this.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg> Show Answer`;
        this.dataset.open = 'false';
      } else {
        // Build parts array — prefer server's answerParts, then match against options
        let parts;
        if (Array.isArray(answerParts) && answerParts.length > 0) {
          parts = answerParts;
        } else if (Array.isArray(options) && options.length > 0) {
          const ansLow = answer.toLowerCase();
          parts = options.filter(opt => ansLow.includes(opt.trim().toLowerCase()));
          if (!parts.length) parts = [answer];
        } else {
          parts = [answer];
        }

        let bodyHtml;
        if (parts.length > 1) {
          bodyHtml = parts.map((p, i) => `
            <div style="display:flex;align-items:flex-start;gap:8px;padding:6px 0;${i < parts.length - 1 ? 'border-bottom:1px solid #2a2a4a;' : ''}">
              <span style="color:${accent};font-weight:900;flex-shrink:0;margin-top:1px;">✓</span>
              <span style="color:${theme.answerColor};font-weight:${theme.answerWeight || DEFAULT_THEME.answerWeight};font-size:14px;line-height:1.4;">${esc(p)}</span>
            </div>`).join('');
        } else {
          bodyHtml = `<div class="answerly-nq-answer-text" style="color:${theme.answerColor}!important;font-weight:${theme.answerWeight || DEFAULT_THEME.answerWeight}!important;">${esc(parts[0] || answer)}</div>`;
        }

        const row = document.createElement('div');
        row.className = 'answerly-nq-answer-row';
        row.style.setProperty('border-color', theme.cardBorder, 'important');
        // See quizSolver.js: the stylesheet's dark box cannot blend into a light page.
        row.style.setProperty('background', answerBgFor(theme), 'important');
        row.innerHTML = `<span class="answerly-nq-answer-lbl" style="color:${accent}!important">Answer</span>${bodyHtml}`;
        this.insertAdjacentElement('afterend', row);
        this.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="transform:rotate(90deg)"><polyline points="9 18 15 12 9 6"/></svg> Hide Answer`;
        this.dataset.open = 'true';
      }
    });
  }

  function renderNQError(card, msg, limitReached) {
    const area = card.querySelector('.answerly-nq-hint-area');
    area.innerHTML = `<div class="answerly-nq-error">${esc(msg)}</div>` +
      (limitReached ? `<div class="answerly-nq-error" style="margin-top:5px!important;">Daily limit reached — resets at midnight UTC.</div>` : '');
  }

  // ── Solve All — direct API path (works in both normal + stealth mode) ────────
  // Bypasses the button-click UI so normal-mode cards are never shown and usage
  // is never burned on free-text/essay questions that can't be auto-selected.
  function _solveAllPass() {
    let delay = 0;
    let skippedImages = 0;   // picture / lossy-maths questions left for the screenshot tool
    let skippedAudio  = 0;   // listening questions: nothing we have can answer these
    findNQQuestions().forEach(qEl => {
      // Skip questions already answered by a previous pass
      const btn = qEl.querySelector(`.answerly-nq-btn.${INJECTED}:not(.answerly-nq-cam-btn)`);
      if (btn?.dataset.opened) return;

      const { questionText: rawStem, options, inputOptionPairs, textInputEls, dropdownRows } = extractNQData(qEl);
      const questionText = nqStemOrFallback(qEl, rawStem);
      if (!questionText) return;

      const hasChoices    = inputOptionPairs.length > 0;
      const hasDropdowns  = dropdownRows.length > 0;
      const isFillInBlank = textInputEls.length > 0 && !hasChoices && !hasDropdowns;
      // Skip free-text / essay — no auto-select possible, don't burn usage
      const orderingItems = nqOrderingItems(qEl);
      const isOrdering    = orderingItems.length >= 2;
      if (!hasChoices && !hasDropdowns && !isFillInBlank && !isOrdering) return;
      // Skip maths whose notation did not survive extraction, and questions
      // whose answer lives in a picture. The inputs look ordinary, so nothing
      // above catches either one, and answering them means guessing — which
      // reads as a normal answer and is wrong most of the time. Counted so the
      // caller can tell the student why some questions were left blank.
      if (nqNeedsHearing(qEl, questionText)) { skippedAudio++; return; }
      // Ordering before the picture skip: its choices are text on the page, so
      // a figure in the stem is no reason to leave the list alone.
      if (isOrdering) {
        setTimeout(() => {
          solveNQOrdering(qEl, questionText, async (orderedTexts, resp, unsupported, upLabel) => {
            if (unsupported || !orderedTexts) return;
            const { placed } = await nqApplyOrder(qEl, orderedTexts, upLabel);
            reportOutcome(resp, placed, placed ? undefined : 'solve-all: ordering did not reach the answer order');
            if (placed && btn) btn.dataset.opened = 'true';
          });
        }, delay);
        // One call, then one menu round trip per move — worst case is a fully
        // reversed list, so leave room for it before the next question starts.
        delay += 2000 + orderingItems.length * orderingItems.length * 120;
        return;
      }
      if (nqNeedsScreenshotFor(qEl, questionText)) { skippedImages++; return; }
      // Skip already-filled text inputs
      if (isFillInBlank && textInputEls[0].value?.trim()) return;
      // Skip dropdown questions where every select already has a real choice
      if (hasDropdowns && dropdownRows.every(r => r.selectEl.selectedIndex > 0)) return;

      if (hasDropdowns) {
        setTimeout(() => {
          solveNQDropdowns(questionText, dropdownRows, (filled) => {
            if (filled && btn) btn.dataset.opened = 'true';
          });
        }, delay);
        // A matching question is one call; independent dropdowns are one each,
        // staggered internally — leave room for the whole set before the next Q.
        delay += isNQMatching(dropdownRows) ? 1600 : (dropdownRows.length * 1400);
        return;
      }

      setTimeout(() => {
        const isMultiSelect = hasChoices && inputOptionPairs[0]?.input.type === 'checkbox';
        sendSolve(
          { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: questionText, options, isMultiSelect,
            blankCount: isFillInBlank ? textInputEls.length : undefined },
          (resp) => {
            if (chrome.runtime.lastError || !resp || resp.error) return;
            const matched = isFillInBlank
              ? autoFillNQText(textInputEls, resp.answer, resp.answerParts)
              : autoSelectNQAnswer(qEl, resp.answer, inputOptionPairs, resp.answerParts, resp.answerIndexes);
            reportOutcome(resp, matched, matched ? undefined : (isFillInBlank ? 'solve-all: no input filled' : 'solve-all: no option matched'));
            if (matched && btn) btn.dataset.opened = 'true';
          }
        );
      }, delay);
      delay += 1200;
    });
    return { delay, skippedImages, skippedAudio }; // time this pass takes, and what it refused
  }

  // The popup fires Solve All TWO ways so it reaches every frame: a runtime
  // message AND a storage write (popup.js). New Quizzes listens for both, so
  // without this guard one click ran solveAll() twice — and since each run does
  // a pass plus a retry, that was FOUR passes over every question. It doubled
  // the student's usage and let two passes race on the same question, where the
  // slower one could overwrite a correct answer with a different one.
  // Classic has had this guard (runSolveAll) all along; this mirrors it.
  let nqSolveAllRunning = false;

  function solveAll() {
    if (nqSolveAllRunning) return;  // repeated triggers never stack (= never double-bill)
    nqSolveAllRunning = true;
    injectStyles();
    injectButtons(); // ensure buttons exist so they can be marked done
    const { delay: firstPassDuration, skippedImages, skippedAudio } = _solveAllPass();
    // Only the first pass reports skips. The retry re-walks the same questions
    // and would skip them again, popping a second toast ~8s later.
    // Audio is NOT recorded as a skipped image: the popup's nudge tells the
    // student to use the screenshot tool, which cannot help them hear.
    if (skippedAudio > 0) showNQScreenshotToast({ count: skippedAudio, audio: true });
    // showNQScreenshotToast records it now, in both modes - see above.
    if (skippedImages > 0) showNQScreenshotToast({ count: skippedImages });
    // Retry pass — catches questions that failed to match on the first attempt
    const retryIn = Math.max(firstPassDuration + 6000, 8000);
    setTimeout(_solveAllPass, retryIn);
    // Release only after the retry has finished dispatching, so a second click
    // during the run can't start an overlapping set of passes.
    setTimeout(() => { nqSolveAllRunning = false; }, retryIn + 5000);
  }

  // ── Fill-in-blank stealth fill (no button click, direct API) ──────────────
  function stealthFillAll() {
    const questions = findNQQuestions();
    let delay = 0;
    questions.forEach(qEl => {
      const hasChoices = !!qEl.querySelector('input[type="radio"], input[type="checkbox"], select');
      if (hasChoices) return;

      const textInputs = Array.from(
        qEl.querySelectorAll('input[type="text"], input[type="number"], textarea')
      ).filter(el => !el.disabled && (el.offsetWidth || el.offsetHeight));
      if (!textInputs.length) return;
      if (textInputs[0].value && textInputs[0].value.trim()) return; // already filled

      const stemContainer = qEl.querySelector('div[tabindex="-1"]');
      const stemContent   = stemContainer
        ? stemContainer.querySelector('.user_content.enhanced')
        : qEl.querySelector('.user_content.enhanced');
      const qText = nqStemText(stemContent);
      if (!qText) return;

      setTimeout(() => {
        sendSolve(
          { type: 'SOLVE_QUESTION', marks: readMarks(qEl), question: qText, options: [], isMultiSelect: false,
            blankCount: textInputs.length },
          (resp) => {
            if (!chrome.runtime.lastError && resp && !resp.error) {
              autoFillNQText(textInputs, resp.answer, resp.answerParts);
            }
          }
        );
      }, delay);
      delay += 1200;
    });
  }

  // ── Cleanup ────────────────────────────────────────────────────────────────
  function removeAll() {
    document.querySelectorAll(`.${INJECTED}`).forEach(el => el.remove());
    observer?.disconnect();
    observer = null;
  }

  // Ignore batches that only describe our own injected nodes — reacting to those
  // re-enters injection and re-triggers the observer in a tight loop.
  function isOurNode(n) {
    if (n.nodeType !== 1) return false;
    if (n.id === 'answerly-nq-stealth-overlay') return true;
    const cl = n.classList;
    return !!cl && (cl.contains(INJECTED) || cl.contains('answerly-nq-card') ||
                    cl.contains('answerly-nq-btn') || cl.contains('answerly-nq-cam-tooltip'));
  }

  // Only our own ADDITIONS are safe to ignore — that is what stops the injection
  // loop. A REMOVAL must always trigger a re-check, including a removal of our
  // own nodes: when React drops an injected button, that batch is byte-identical
  // to one of our own teardowns, and calling it "ours" is what left the ? button
  // gone for good. Re-injection is idempotent, so reacting costs nothing.
  function isSelfMutation(records) {
    for (const r of records) {
      for (const n of r.removedNodes) if (n.nodeType === 1) return false;
      for (const n of r.addedNodes)   if (n.nodeType === 1 && !isOurNode(n)) return false;
    }
    return true;
  }

  function startObserver() {
    if (observer) return;
    if (!document.body) return;
    // Watch for New Quizzes React re-rendering new question wrappers
    let scheduled = false;
    observer = new MutationObserver((records) => {
      // Not our page — do no work at all. This is what keeps the two engines from
      // driving each other in a loop now that both can be live on one document.
      if (!isNQPage()) return;
      if (isSelfMutation(records)) return;
      if (scheduled) return;                 // coalesce bursts into one pass
      scheduled = true;
      setTimeout(() => {
        scheduled = false;
        if (solverActive) injectButtons();
        else if (screenshotStealthActive) injectCameraOnlyButtons();
        // A re-render can move the header without touching our buttons.
        // Style writes are not childList mutations, so this cannot re-fire us.
        layoutAllNQButtons();
      }, 250);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────
  function activate() {
    solverActive = true;
    injectStyles();
    const themeKey = currentCode ? 'answerlyTheme_' + currentCode : 'answerlyTheme';
    chrome.storage.local.get(themeKey, (t) => {
      if (t[themeKey]) theme = { ...DEFAULT_THEME, ...t[themeKey] };
      applyThemeVars();
      injectButtons();
      startObserver();
    });
  }

  function deactivate() {
    solverActive = false;
    removeAll();
    // If screenshot stealth is still on, keep camera buttons alive independently
    if (screenshotStealthActive) {
      injectCameraOnlyButtons();
      startObserver();
    }
  }

  // ── Storage-based state sync ───────────────────────────────────────────────
  // Primary mechanism for receiving popup toggle events in the quiz-lti iframe.
  // chrome.tabs.sendMessage targets the main frame — storage.onChanged reaches all frames.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;

    if (changes.answerlyQuizActive !== undefined) {
      if (changes.answerlyQuizActive.newValue) activate();
      else deactivate();
    }

    if (changes.answerlyQuizStealthActive !== undefined) {
      stealthHidden = !!changes.answerlyQuizStealthActive.newValue;
      if (solverActive) { removeAll(); injectButtons(); startObserver(); }
    }

    // Either half of the screenshot pair can change on its own, and the stealth
    // flag alone does not mean the tool is on, so re-read both rather than
    // trusting the one key that fired.
    if (changes.answerlyScreenshotStealthActive !== undefined ||
        changes.answerlyScreenshotActive !== undefined) {
      chrome.storage.local.get(
        ['answerlyScreenshotActive', 'answerlyScreenshotStealthActive'],
        (s) => {
          if (chrome.runtime.lastError || !s) return;
          screenshotStealthActive = !!(s.answerlyScreenshotActive && s.answerlyScreenshotStealthActive);
          removeAll();
          if (solverActive) { injectButtons(); startObserver(); }
          else if (screenshotStealthActive) { injectStyles(); injectCameraOnlyButtons(); startObserver(); }
        }
      );
    }

    // Sign-in, sign-out or a code switch changes which answerlyTheme_<code> key
    // is ours. Without this the engine kept the old code and silently rendered
    // the previous user's colours until the page was reloaded.
    if (changes.answerlySession !== undefined) {
      // Buttons already on the page carry the OLD user's accent inline, and
      // injectButtons() deliberately skips a wrapper that already has a current
      // button — so without clearing first, the reloaded theme never repaints.
      removeAll();
      syncFromStorage();
      return;
    }

    // Solve All trigger — popup sets answerlyNQSolveAll to a timestamp.
    // _solveAllPass() (called inside solveAll) handles all question types including
    // fill-in-blank, so no separate stealthFillAll call is needed here.
    if (changes.answerlyNQSolveAll) {
      setTimeout(solveAll, 300);
    }

    // Theme changes
    const themeKey = currentCode ? 'answerlyTheme_' + currentCode : 'answerlyTheme';
    if (changes[themeKey] && solverActive) {
      theme = { ...DEFAULT_THEME, ...changes[themeKey].newValue };
      applyThemeVars();
      // An answer already on screen keeps the colours it was built with, so a
      // theme change left a black box sitting inside a freshly pale card.
      document.querySelectorAll('.answerly-nq-answer-row').forEach(r => {
        r.style.setProperty('background', answerBgFor(theme), 'important');
        r.style.setProperty('border-color', theme.cardBorder, 'important');
        r.querySelectorAll('.answerly-nq-answer-text').forEach(t => {

          t.style.setProperty('color', theme.answerColor, 'important');

          t.style.setProperty('font-weight', String(theme.answerWeight || DEFAULT_THEME.answerWeight), 'important');

        });
      });
      removeAll();
      injectStyles();
      injectButtons();
      startObserver();
    }
  });

  // ── Runtime message listener ───────────────────────────────────────────────
  // Background.js injects this script and may also forward messages to it.
  // This handles both manual injection (background.js executeScript + sendMessage)
  // and manifest-declared auto-injection.
  chrome.runtime.onMessage.addListener((msg) => {
    // Sent by background.js after a page navigation — storage is authoritative.
    if (msg.type === 'ANSWERLY_SYNC') { syncFromStorage(); return; }

    if (msg.type === 'QUIZ_SOLVER_ON') {
      if (msg.stealth !== undefined) stealthHidden = msg.stealth;
      activate();
    }
    if (msg.type === 'QUIZ_SOLVER_OFF') deactivate();

    if (msg.type === 'QUIZ_STEALTH_ON') {
      stealthHidden = true;
      if (solverActive) { removeAll(); injectButtons(); startObserver(); }
    }
    if (msg.type === 'QUIZ_STEALTH_OFF') {
      stealthHidden = false;
      if (solverActive) { removeAll(); injectButtons(); startObserver(); }
    }

    if (msg.type === 'SOLVE_ALL') {
      setTimeout(solveAll, 300);
    }

    if (msg.type === 'SS_STEALTH_ON') {
      screenshotStealthActive = true;
      removeAll();
      if (solverActive) { injectButtons(); startObserver(); }
      else              { injectCameraOnlyButtons(); startObserver(); }
    }
    if (msg.type === 'SS_STEALTH_OFF') {
      screenshotStealthActive = false;
      removeAll();
      if (solverActive) { injectButtons(); startObserver(); }
    }
  });

  // ── Initialize / re-sync from storage ─────────────────────────────────────
  // Because this script runs inside an iframe, the popup may have already
  // activated the solver before this frame loaded. Storage is authoritative,
  // so this also runs on ANSWERLY_SYNC after a page navigation.
  function syncFromStorage() {
    chrome.storage.local.get([
      'answerlyQuizActive', 'answerlyQuizStealthActive',
      'answerlyScreenshotActive', 'answerlyScreenshotStealthActive', 'answerlySession'
    ], (s) => {
      // A failed read (worker restart / invalidated context) comes back empty.
      // quizSolver.js has bailed out here for a long time; this engine did not,
      // so a blank read tore the buttons off a working page. Keep what is up.
      if (chrome.runtime.lastError || !s || typeof s !== 'object') return;
      if (stateReady && currentCode && !s.answerlySession) return;
      stateReady              = true;
      currentCode             = s.answerlySession?.code || null;
      stealthHidden           = !!s.answerlyQuizStealthActive;
      // A stealth flag is only meaningful while its PARENT tool is on. The
      // screenshot widget's own X button clears answerlyScreenshotActive but
      // leaves the stealth flag stranded `true`, which made camera buttons
      // show up on a fresh quiz with the toggle off. Classic gates on both.
      screenshotStealthActive = !!(s.answerlyScreenshotActive && s.answerlyScreenshotStealthActive);
      if (s.answerlyQuizActive) {
        activate(); // handles camera buttons too via injectButtons()
      } else if (screenshotStealthActive) {
        injectStyles();
        injectCameraOnlyButtons();
        startObserver();
      } else {
        deactivate();
      }
    });
  }

  // ── Recovery timer ─────────────────────────────────────────────────────────
  // quizSolver.js and screenshotTool.js have had one of these for a long time;
  // this engine had none, which is why a vanished button came back on Classic
  // within ~2s but stayed gone on New Quizzes until a reload. The observer can
  // still miss a removal (a coalesced batch, a detached subtree), and React
  // re-renders here constantly, so a timer is the only reliable backstop.
  //
  // Purely additive, per the state rules: injectButtons() and
  // injectCameraOnlyButtons() skip any wrapper that already carries a current
  // button, so this can never tear down a good one — it only fills gaps.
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

  // Resizing reflows the header and the wrapper differently, so the offset has
  // to be re-read. Debounced: a drag fires this dozens of times a second.
  let nqResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(nqResizeTimer);
    nqResizeTimer = setTimeout(layoutAllNQButtons, 120);
  });
  // Canvas's web fonts arrive AFTER the buttons are first placed, and swapping
  // them in widens the type and points labels with no DOM mutation and no resize
  // - so neither of the hooks above sees it. Measured in the harness: a pure
  // reflow left the buttons sitting on top of the label until the 2s timer came
  // round. Re-measure the moment fonts finish instead.
  try {
    if (document.fonts) {
      document.fonts.ready.then(layoutAllNQButtons).catch(() => {});
      if (document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', layoutAllNQButtons);
    }
  } catch { /* FontFaceSet unavailable: the timer still covers it */ }

  let nqRecheckPending = false;
  setInterval(() => {
    if (answerlyContextLost()) { showAnswerlyReloadNotice(); return; }
    if (!isNQPage()) return;
    if (solverActive)                 { injectStyles(); injectButtons(); startObserver(); try { getRelatedQuestions(); } catch {} maybeShowNotesNudge(); }
    else if (screenshotStealthActive) { injectStyles(); injectCameraOnlyButtons(); startObserver(); }
    // Re-measure every pass: the offset over the header row is read from live
    // rects, and fonts, zoom and the course sidebar can all reflow the page.
    if (solverActive || screenshotStealthActive) layoutAllNQButtons();
    else if (!nqRecheckPending) {
      // Nothing should be on the page. Re-verify against storage now and then so
      // one bad read can never leave it permanently bare.
      nqRecheckPending = true;
      setTimeout(() => { nqRecheckPending = false; syncFromStorage(); }, 3000);
    }
  }, 2000);

  syncFromStorage();

})();
} // end guard
