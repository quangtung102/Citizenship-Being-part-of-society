/**
 * Citizenship: Being part of society — shared.js
 * Single source of truth for config, API client, audio/TTS, normalisation,
 * grading, content validation, stage unlocking, and task-type registry.
 */

(function (global) {
  'use strict';

  /* ========================================================================
   * 1. SINGLE CONFIG BLOCK
   * ======================================================================== */
  const APP_CONFIG = {
    API_URL: 'https://script.google.com/macros/s/AKfycbx5r06m45GcTysBgVIm0IzMPhUe8iscSxqTr503KIDAeGtwrx9eZmOB1XPtjbvBFz7Y5A/exec',
    UNIT_ID: 'citizenship-g9-u1',
    FETCH_TIMEOUT_MS: 15000,
    SYNC_DEBOUNCE_MS: 800,
    GROUP_POLL_MS: 20000,
    DASHBOARD_POLL_MS: 30000,
    MAX_AUDIO_SEC: 60,
    MAX_FILE_MB: 10
  };

  /* ========================================================================
   * 2. GENERAL UTILITIES, ESCAPING, HASHING & DATES
   * ======================================================================== */
  function escapeHtml(str) {
    return String(str === undefined || str === null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeUnicode(str) {
    return String(str === undefined || str === null ? '' : str).normalize('NFC').trim().replace(/\s+/g, ' ');
  }

  function titleCaseName(str) {
    const clean = normalizeUnicode(str);
    return clean.split(' ').map(function (w) {
      if (!w) return '';
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    }).join(' ');
  }

  function fnv1a32(str, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }

  function computeStudentKey(name, className, studentNumber) {
    const n = normalizeUnicode(name).toLowerCase();
    const c = normalizeUnicode(className).toLowerCase();
    const num = normalizeUnicode(studentNumber || '').toLowerCase();
    const raw = n + '|' + c + '|' + num;
    return 'st_' + fnv1a32(raw, 0x811c9dc5) + fnv1a32(raw + ':u1', 0x9e3779b9);
  }

  function getClientId() {
    try {
      let cid = localStorage.getItem('cit_client_id');
      if (!cid) {
        cid = 'cl_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        localStorage.setItem('cit_client_id', cid);
      }
      return cid;
    } catch (e) {
      return 'cl_ephemeral_' + Date.now().toString(36);
    }
  }

  function makeIdempotencyKey(studentKey, taskId, attempt) {
    return [studentKey, taskId, attempt, Date.now().toString(36), Math.random().toString(36).slice(2, 7)].join('_');
  }

  function formatDateDDMMYYYY(isoOrDate) {
    if (!isoOrDate) return '—';
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(String(isoOrDate))) return String(isoOrDate);
    const d = new Date(isoOrDate);
    if (isNaN(d.getTime())) return String(isoOrDate);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return dd + '/' + mm + '/' + yyyy;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m === 0) return r + 's';
    return m + 'm ' + String(r).padStart(2, '0') + 's';
  }

  function countWords(str) {
    const clean = normalizeUnicode(str);
    if (!clean) return 0;
    return clean.split(/\s+/).filter(Boolean).length;
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  /* ========================================================================
   * 3. API CLIENT (15s TIMEOUT, TEXT/PLAIN NO-PREFLIGHT)
   * ======================================================================== */
  async function fetchWithTimeout(url, options, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, timeoutMs || APP_CONFIG.FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch (e) {
        throw new Error('Server returned an unexpected response.');
      }
      return json;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('Connection timed out. Please check your internet and try again.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const API = {
    async get(action, params) {
      const qs = new URLSearchParams(Object.assign({ action: action, unitId: APP_CONFIG.UNIT_ID }, params || {}));
      const json = await fetchWithTimeout(APP_CONFIG.API_URL + '?' + qs.toString(), { method: 'GET' });
      if (!json.ok) {
        const e = new Error((json.error && json.error.message) || 'Request failed.');
        e.code = (json.error && json.error.code) || 'SERVER_ERROR';
        throw e;
      }
      return json.data;
    },

    async post(action, payload, opts) {
      const o = opts || {};
      const body = {
        action: action,
        unitId: APP_CONFIG.UNIT_ID,
        token: o.token || '',
        studentKey: o.studentKey || '',
        clientId: getClientId(),
        payload: payload || {}
      };
      const json = await fetchWithTimeout(APP_CONFIG.API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body)
      }, o.timeoutMs || APP_CONFIG.FETCH_TIMEOUT_MS);
      if (!json.ok) {
        const e = new Error((json.error && json.error.message) || 'Request failed.');
        e.code = (json.error && json.error.code) || 'SERVER_ERROR';
        throw e;
      }
      return json.data;
    },

    logError(page, message, stack, studentKey) {
      try {
        this.post('logClientError', {
          page: page,
          message: String(message || '').slice(0, 400),
          stack: String(stack || '').slice(0, 1200),
          userAgent: navigator.userAgent || '',
          studentKey: studentKey || ''
        }, { timeoutMs: 5000 }).catch(function () {});
      } catch (e) {}
    }
  };

  /* ========================================================================
   * 4. AUDIO & SPEECH SYNTHESIS MANAGER (RULE 4.6)
   * ======================================================================== */
  const AudioManager = (function () {
    let currentAudioEl = null;
    let voicesLoaded = false;
    let cachedVoices = [];
    let activeSpeakingId = null;

    function loadVoicesAsync(maxWaitMs) {
      return new Promise(function (resolve) {
        if (!('speechSynthesis' in global) || !global.speechSynthesis) {
          resolve([]);
          return;
        }
        const synth = global.speechSynthesis;
        const list = synth.getVoices();
        if (list && list.length > 0) {
          voicesLoaded = true;
          cachedVoices = list;
          resolve(list);
          return;
        }
        let done = false;
        const finish = function () {
          if (done) return;
          done = true;
          cachedVoices = synth.getVoices() || [];
          voicesLoaded = cachedVoices.length > 0;
          resolve(cachedVoices);
        };
        const prevHandler = synth.onvoiceschanged;
        synth.onvoiceschanged = function () {
          if (typeof prevHandler === 'function') prevHandler();
          finish();
        };
        const start = Date.now();
        const poll = setInterval(function () {
          const v = synth.getVoices();
          if ((v && v.length > 0) || (Date.now() - start >= (maxWaitMs || 3000))) {
            clearInterval(poll);
            finish();
          }
        }, 150);
      });
    }

    function pickBestVoice(voices, preferredLang) {
      if (!voices || !voices.length) return null;
      const langPref = (preferredLang || 'en-GB').toLowerCase();
      const enVoices = voices.filter(function (v) {
        return v.lang && (v.lang.toLowerCase().indexOf('en-gb') === 0 || v.lang.toLowerCase().indexOf('en-us') === 0 || v.lang.toLowerCase().indexOf('en') === 0);
      });
      if (!enVoices.length) return null;

      function scoreVoice(v) {
        let s = 0;
        const n = (v.name || '').toLowerCase();
        const l = (v.lang || '').toLowerCase();
        if (l.indexOf(langPref) === 0) s += 30;
        else if (l.indexOf('en-gb') === 0 || l.indexOf('en-us') === 0) s += 20;
        if (n.indexOf('natural') !== -1 || n.indexOf('neural') !== -1) s += 40;
        if (n.indexOf('online') !== -1 && n.indexOf('microsoft') !== -1) s += 35;
        if (n.indexOf('google') !== -1) s += 25;
        if (n.indexOf('samantha') !== -1 || n.indexOf('daniel') !== -1 || n.indexOf('serena') !== -1) s += 15;
        return s;
      }

      enVoices.sort(function (a, b) { return scoreVoice(b) - scoreVoice(a); });
      return enVoices[0];
    }

    function splitIntoSentences(text) {
      const clean = String(text || '').trim();
      if (!clean) return [];
      const parts = clean.match(/[^.!?]+[.!?]*/g) || [clean];
      return parts.map(function (p) { return p.trim(); }).filter(Boolean);
    }

    function stop() {
      activeSpeakingId = null;
      if (currentAudioEl) {
        try {
          currentAudioEl.pause();
          currentAudioEl.currentTime = 0;
        } catch (e) {}
        currentAudioEl = null;
      }
      if ('speechSynthesis' in global && global.speechSynthesis) {
        try { global.speechSynthesis.cancel(); } catch (e) {}
      }
    }

    async function play(opts) {
      // opts: { url, text, rate, lang, onStart, onEnd, onError }
      stop();
      const rate = Number(opts.rate) || 1.0;
      const playId = 'play_' + Date.now();
      activeSpeakingId = playId;

      // 1. Uploaded MP3/OGG URL preferred
      if (opts.url && String(opts.url).trim()) {
        return new Promise(function (resolve) {
          const audio = new Audio();
          audio.preload = 'none';
          audio.playbackRate = rate;
          audio.src = opts.url;
          currentAudioEl = audio;
          audio.onplay = function () { if (opts.onStart) opts.onStart(); };
          audio.onended = function () {
            if (activeSpeakingId === playId) activeSpeakingId = null;
            if (opts.onEnd) opts.onEnd();
            resolve({ ok: true, mode: 'file' });
          };
          audio.onerror = function () {
            // Fall back to TTS if audio file fails
            if (opts.text) {
              speakTTS(opts, playId).then(resolve);
            } else {
              if (opts.onError) opts.onError('Audio is not available on this device.');
              resolve({ ok: false, mode: 'none' });
            }
          };
          audio.play().catch(function () {
            if (opts.text) {
              speakTTS(opts, playId).then(resolve);
            } else {
              if (opts.onError) opts.onError('Audio is not available on this device.');
              resolve({ ok: false, mode: 'none' });
            }
          });
        });
      }

      // 2. SpeechSynthesis fallback
      return speakTTS(opts, playId);
    }

    async function speakTTS(opts, playId) {
      if (!('speechSynthesis' in global) || !global.speechSynthesis || !opts.text) {
        if (opts.onError) opts.onError('Audio is not available on this device.');
        return { ok: false, mode: 'none' };
      }
      const synth = global.speechSynthesis;
      try { synth.cancel(); } catch (e) {}

      const voices = voicesLoaded ? cachedVoices : await loadVoicesAsync(3000);
      if (activeSpeakingId !== playId) return { ok: false, mode: 'cancelled' };

      const voice = pickBestVoice(voices, opts.lang || 'en-GB');
      const chunks = splitIntoSentences(opts.text);
      if (!chunks.length) return { ok: false, mode: 'none' };

      return new Promise(function (resolve) {
        let idx = 0;
        let started = false;

        function nextChunk() {
          if (activeSpeakingId !== playId) {
            resolve({ ok: false, mode: 'cancelled' });
            return;
          }
          if (idx >= chunks.length) {
            activeSpeakingId = null;
            if (opts.onEnd) opts.onEnd();
            resolve({ ok: true, mode: 'tts' });
            return;
          }
          const utt = new SpeechSynthesisUtterance(chunks[idx]);
          if (voice) utt.voice = voice;
          utt.lang = (voice && voice.lang) || opts.lang || 'en-GB';
          utt.rate = Number(opts.rate) || 1.0;
          utt.onstart = function () {
            if (!started) {
              started = true;
              if (opts.onStart) opts.onStart();
            }
          };
          utt.onend = function () {
            idx++;
            nextChunk();
          };
          utt.onerror = function () {
            activeSpeakingId = null;
            if (opts.onError) opts.onError('Audio is not available on this device.');
            resolve({ ok: false, mode: 'error' });
          };
          synth.speak(utt);
        }
        nextChunk();
      });
    }

    function isAvailable() {
      return Boolean('speechSynthesis' in global && global.speechSynthesis);
    }

    return {
      loadVoicesAsync: loadVoicesAsync,
      play: play,
      stop: stop,
      isAvailable: isAvailable
    };
  })();

  /* ========================================================================
   * 5. NORMALISATION, SPELLING CHECK & GRADING ENGINE (RULE 4.5)
   * ======================================================================== */
  function normalizeAnswer(str, opts) {
    const o = opts || {};
    let s = String(str === undefined || str === null ? '' : str)
      .normalize('NFC')
      .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
      .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
      .replace(/[\u2013\u2014]/g, '-')
      .toLowerCase()
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/[.!?,;:]+$/g, '')
      .trim();

    // Treat well-being / well being / wellbeing as equal
    s = s.replace(/\bwell[\s-]+being\b/g, 'wellbeing');
    // Treat multi-cultural / multicultural as equal
    s = s.replace(/\bmulti[\s-]+cultural\b/g, 'multicultural');

    if (!o.keepArticles) {
      s = s.replace(/^(a|an|the)\s+/i, '').trim();
    }
    return s;
  }

  function levenshtein(a, b) {
    if (a === b) return 0;
    const m = a.length;
    const n = b.length;
    if (!m) return n;
    if (!n) return m;
    const dp = new Array(n + 1);
    for (let j = 0; j <= n; j++) dp[j] = j;
    for (let i = 1; i <= m; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= n; j++) {
        const tmp = dp[j];
        const cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
        dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
        prev = tmp;
      }
    }
    return dp[n];
  }

  function isNearSpelling(givenNorm, targetNorm) {
    if (!givenNorm || !targetNorm) return false;
    if (givenNorm.indexOf(' ') !== -1 || targetNorm.indexOf(' ') !== -1) return false;
    if (targetNorm.length < 6) return false;
    return levenshtein(givenNorm, targetNorm) === 1;
  }

  function matchesPlural(givenNorm, targetNorm) {
    if (givenNorm === targetNorm) return true;
    if (givenNorm === targetNorm + 's' || targetNorm === givenNorm + 's') return true;
    if (givenNorm === targetNorm + 'es' || targetNorm === givenNorm + 'es') return true;
    if (targetNorm.endsWith('y') && givenNorm === targetNorm.slice(0, -1) + 'ies') return true;
    if (givenNorm.endsWith('y') && targetNorm === givenNorm.slice(0, -1) + 'ies') return true;
    return false;
  }

  function gradeGapSpec(spec, rawInput, usedSetValues) {
    const givenRaw = String(rawInput === undefined || rawInput === null ? '' : rawInput).trim();
    const wc = countWords(givenRaw);

    if (!givenRaw) {
      return { correct: false, almost: false, given: '', message: 'No answer entered.', grammarTag: '' };
    }
    if (spec.maxWords && wc > spec.maxWords) {
      return {
        correct: false,
        almost: false,
        given: givenRaw,
        message: 'Too many words (max ' + spec.maxWords + ').',
        grammarTag: ''
      };
    }

    const givenNorm = normalizeAnswer(givenRaw);

    if (spec.specType === 'keywords') {
      const groups = spec.keywordGroups || [];
      let allMatched = true;
      for (let i = 0; i < groups.length; i++) {
        const synonyms = groups[i] || [];
        const hit = synonyms.some(function (kw) {
          const kNorm = normalizeAnswer(kw);
          return givenNorm.indexOf(kNorm) !== -1;
        });
        if (!hit) {
          allMatched = false;
          break;
        }
      }
      return {
        correct: allMatched,
        almost: false,
        given: givenRaw,
        message: allMatched ? 'Correct!' : (spec.hint || 'Check the reading text and include the key ideas.'),
        grammarTag: ''
      };
    }

    // exact or set
    const acceptedList = (spec.accepted || []).map(function (a) { return normalizeAnswer(a); });
    let matchedTarget = null;

    for (let i = 0; i < acceptedList.length; i++) {
      const target = acceptedList[i];
      const exactHit = (givenNorm === target) || (spec.allowPlural && matchesPlural(givenNorm, target));
      if (exactHit) {
        if (spec.specType === 'set' && usedSetValues && usedSetValues[target]) {
          return {
            correct: false,
            almost: false,
            given: givenRaw,
            message: 'You already used this answer in another gap.',
            grammarTag: ''
          };
        }
        matchedTarget = target;
        if (spec.specType === 'set' && usedSetValues) {
          usedSetValues[target] = true;
        }
        break;
      }
    }

    if (matchedTarget !== null) {
      const gTag = (spec.grammarTagMap && spec.grammarTagMap[matchedTarget]) ? spec.grammarTagMap[matchedTarget] : '';
      return { correct: true, almost: false, given: givenRaw, message: 'Correct!', grammarTag: gTag };
    }

    // Check edit distance 1 (words >= 6 letters)
    for (let i = 0; i < acceptedList.length; i++) {
      if (isNearSpelling(givenNorm, acceptedList[i])) {
        return {
          correct: false,
          almost: true,
          given: givenRaw,
          message: 'Almost! Check your spelling.',
          grammarTag: ''
        };
      }
    }

    return {
      correct: false,
      almost: false,
      given: givenRaw,
      message: spec.hint || 'Not quite. Try again.',
      grammarTag: ''
    };
  }

  function gradeGapList(gaps, answerMap) {
    const ans = answerMap && typeof answerMap === 'object' ? answerMap : {};
    const items = {};
    const setTrackers = {};
    let score = 0;
    const maxScore = gaps.length;

    gaps.forEach(function (spec) {
      let tracker = null;
      if (spec.specType === 'set') {
        const sg = spec.setGroup || 'default';
        if (!setTrackers[sg]) setTrackers[sg] = {};
        tracker = setTrackers[sg];
      }
      const res = gradeGapSpec(spec, ans[spec.id], tracker);
      if (res.correct) score++;
      items[spec.id] = res;
    });

    return { score: score, maxScore: maxScore, items: items };
  }

  /* ========================================================================
   * 6. READING FIRST-OCCURRENCE HIGHLIGHTER (RULE 4.8)
   * ======================================================================== */
  function highlightFirstOccurrences(paragraphs, glossary, enabled) {
    if (!enabled || !Array.isArray(glossary)) {
      return paragraphs.map(function (p) { return escapeHtml(p); });
    }
    const keyEntries = glossary.filter(function (g) { return g.isKeyWord; });
    const seenIds = {};

    // Build list of { id, word, pattern }
    const matchers = keyEntries.map(function (g) {
      const forms = [g.word].concat(g.aliases || []).filter(Boolean)
        .sort(function (a, b) { return b.length - a.length; })
        .map(function (w) { return w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); });
      return {
        id: g.id,
        regex: new RegExp('\\b(' + forms.join('|') + ')\\b', 'gi')
      };
    });

    return paragraphs.map(function (para) {
      const tokens = [];
      let working = String(para || '');

      // Find earliest occurrence per unseen word in this paragraph
      const hits = [];
      matchers.forEach(function (m) {
        if (seenIds[m.id]) return;
        m.regex.lastIndex = 0;
        const match = m.regex.exec(working);
        if (match) {
          hits.push({
            id: m.id,
            start: match.index,
            end: match.index + match[0].length,
            text: match[0]
          });
        }
      });

      hits.sort(function (a, b) { return a.start - b.start; });
      const nonOverlapping = [];
      let cursor = 0;
      hits.forEach(function (h) {
        if (h.start >= cursor && !seenIds[h.id]) {
          nonOverlapping.push(h);
          seenIds[h.id] = true;
          cursor = h.end;
        }
      });

      let pos = 0;
      nonOverlapping.forEach(function (h) {
        if (h.start > pos) tokens.push(escapeHtml(working.slice(pos, h.start)));
        tokens.push('<button type="button" class="hl-word" data-glossary-id="' + escapeHtml(h.id) + '">' + escapeHtml(h.text) + '</button>');
        pos = h.end;
      });
      if (pos < working.length) tokens.push(escapeHtml(working.slice(pos)));
      return tokens.join('');
    });
  }

  /* ========================================================================
   * 7. TASK-TYPE REGISTRY (SINGLE SOURCE OF TRUTH — RULE 1.2)
   * ======================================================================== */
  const TASK_REGISTRY = {
    info_page: {
      type: 'info_page',
      label: 'Info / Steps Page',
      allowedModes: ['UNGRADED'],
      defaultConfig: { bodyEn: '', bodyVi: '', audioId: '', imageIds: [], confirmLabel: 'I have read this' },
      schema: [
        { key: 'bodyEn', label: 'Body text (EN)', kind: 'textarea' },
        { key: 'bodyVi', label: 'Body text (VI)', kind: 'textarea' },
        { key: 'audioId', label: 'Audio ID (optional)', kind: 'text' },
        { key: 'confirmLabel', label: 'Confirm button label', kind: 'text' }
      ],
      validate: function (task) { return []; },
      grade: function (task, ans) { return { score: 0, maxScore: 0, items: {}, completed: Boolean(ans && ans.confirmed) }; },
      formatShortKey: function () { return ''; }
    },

    warmup_tick: {
      type: 'warmup_tick',
      label: 'Warm-up: Listen, Preview & Tick',
      allowedModes: ['UNGRADED'],
      defaultConfig: {
        introAudioId: '', pictureIds: ['pic1', 'pic2'],
        step1En: '', step1Vi: '', step2En: '', step2Vi: '', step3En: '', step3Vi: '',
        vocab: [], minTicks: 3, suggestions: { pic1: [], pic2: [] }
      },
      schema: [
        { key: 'introAudioId', label: 'Step 1 Audio ID', kind: 'text' },
        { key: 'step1En', label: 'Step 1 Instructions (EN)', kind: 'textarea' },
        { key: 'step1Vi', label: 'Step 1 Instructions (VI)', kind: 'textarea' },
        { key: 'step2En', label: 'Step 2 Instructions (EN)', kind: 'textarea' },
        { key: 'step2Vi', label: 'Step 2 Instructions (VI)', kind: 'textarea' },
        { key: 'step3En', label: 'Step 3 Instructions (EN)', kind: 'textarea' },
        { key: 'step3Vi', label: 'Step 3 Instructions (VI)', kind: 'textarea' },
        { key: 'minTicks', label: 'Minimum ticked words', kind: 'number' },
        { key: 'vocab', label: 'Preview words (JSON)', kind: 'json' },
        { key: 'suggestions', label: 'Teacher suggestions per picture (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        const errs = [];
        if (!task.config || !Array.isArray(task.config.vocab) || !task.config.vocab.length) {
          errs.push('Warm-up task needs at least 1 preview word.');
        }
        return errs;
      },
      grade: function (task, ans) {
        const ticks = (ans && ans.ticks) ? ans.ticks : {};
        const validCount = Object.keys(ticks).filter(function (w) { return ticks[w] && ticks[w].checked && ticks[w].where; }).length;
        const minT = (task.config && task.config.minTicks) || 3;
        return { score: 0, maxScore: 0, items: {}, completed: validCount >= minT, validCount: validCount };
      },
      formatShortKey: function () { return ''; }
    },

    writing_audio: {
      type: 'writing_audio',
      label: 'Writing + Optional Voice Recording',
      allowedModes: ['REVIEW', 'UNGRADED'],
      defaultConfig: { questions: [], softHintEn: '', softHintVi: '', minWords: 4, allowAudio: true, maxAudioSec: 60 },
      schema: [
        { key: 'softHintEn', label: 'Soft hint (EN)', kind: 'text' },
        { key: 'softHintVi', label: 'Soft hint (VI)', kind: 'text' },
        { key: 'minWords', label: 'Minimum words per answer', kind: 'number' },
        { key: 'allowAudio', label: 'Allow voice recording', kind: 'boolean' },
        { key: 'questions', label: 'Questions (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        if (!task.config || !Array.isArray(task.config.questions) || !task.config.questions.length) {
          return ['Writing task requires at least 1 question.'];
        }
        return [];
      },
      grade: function (task, ans) {
        const qs = (task.config && task.config.questions) || [];
        const minW = (task.config && task.config.minWords) || 4;
        const texts = (ans && ans.texts) || {};
        const audioUrls = (ans && ans.audioUrls) || {};
        const allOk = qs.every(function (q) {
          return countWords(texts[q.id] || '') >= minW || Boolean(audioUrls[q.id]);
        });
        return { score: 0, maxScore: task.points || 0, items: {}, completed: allOk };
      },
      formatShortKey: function () { return ''; }
    },

    video_flashcards: {
      type: 'video_flashcards',
      label: 'Video + Glossary Flashcards',
      allowedModes: ['UNGRADED'],
      defaultConfig: { videoUrl: '', placeholderNote: '', minFlashcards: 5 },
      schema: [
        { key: 'videoUrl', label: 'Video URL (YouTube or Drive)', kind: 'text' },
        { key: 'placeholderNote', label: 'Placeholder note if empty', kind: 'text' },
        { key: 'minFlashcards', label: 'Minimum flashcards to flip', kind: 'number' }
      ],
      validate: function () { return []; },
      grade: function (task, ans) {
        const watched = Boolean(ans && ans.watchedVideo);
        const flipped = Number(ans && ans.flippedCount) || 0;
        const minF = (task.config && task.config.minFlashcards) || 5;
        return { score: 0, maxScore: 0, items: {}, completed: watched && flipped >= minF };
      },
      formatShortKey: function () { return ''; }
    },

    matching: {
      type: 'matching',
      label: 'Matching (Words to Meanings)',
      allowedModes: ['AUTO'],
      defaultConfig: { words: [], meanings: [], key: {} },
      schema: [
        { key: 'words', label: 'Words list (JSON)', kind: 'json' },
        { key: 'meanings', label: 'Meanings list (JSON)', kind: 'json' },
        { key: 'key', label: 'Answer key map {id: code} (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        const errs = [];
        const cfg = task.config || {};
        if (!Array.isArray(cfg.words) || !cfg.words.length) errs.push('Matching needs words.');
        if (!cfg.key || Object.keys(cfg.key).length < (cfg.words || []).length) errs.push('Matching is missing answer keys.');
        return errs;
      },
      grade: function (task, ans) {
        const cfg = task.config || {};
        const key = cfg.key || {};
        const pairs = (ans && ans.pairs) ? ans.pairs : (ans || {});
        const items = {};
        let score = 0;
        const words = cfg.words || [];
        words.forEach(function (w) {
          const given = String(pairs[w.id] || '').trim().toLowerCase();
          const expected = String(key[w.id] || '').trim().toLowerCase();
          const ok = Boolean(given && given === expected);
          if (ok) score++;
          items[w.id] = { correct: ok, given: given, expected: expected };
        });
        return { score: score, maxScore: words.length, items: items };
      },
      formatShortKey: function (task) {
        const cfg = task.config || {};
        return (cfg.words || []).map(function (w) {
          return w.label + ' → ' + (cfg.key[w.id] || '?');
        }).join(' · ');
      }
    },

    reading_study: {
      type: 'reading_study',
      label: 'Reading Study + Checkpoint',
      allowedModes: ['UNGRADED'],
      defaultConfig: { parts: [], checkpoint: { question: '', modelAnswer: '' }, highlightEnabled: true },
      schema: [
        { key: 'highlightEnabled', label: 'Highlight first occurrence of key words', kind: 'boolean' },
        { key: 'parts', label: 'Reading parts (JSON)', kind: 'json' },
        { key: 'checkpoint', label: 'Understanding checkpoint (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        if (!task.config || !Array.isArray(task.config.parts) || !task.config.parts.length) {
          return ['Reading task needs at least 1 part.'];
        }
        return [];
      },
      grade: function (task, ans) {
        const a = ans || {};
        const parts = (task.config && task.config.parts) || [];
        const opened = a.openedParts || {};
        const allOpened = parts.every(function (p) { return Boolean(opened[p.id]); });
        const completed = allOpened && Boolean(a.finishedReading) && Boolean(a.checkpointOpened);
        return { score: 0, maxScore: 0, items: {}, completed: completed };
      },
      formatShortKey: function () { return ''; }
    },

    fact_file_table: {
      type: 'fact_file_table',
      label: 'Fact File Table (Gap-fill)',
      allowedModes: ['AUTO'],
      defaultConfig: { headers: ['Fact file', 'Your answers'], rows: [], gaps: [] },
      schema: [
        { key: 'headers', label: 'Table headers (JSON)', kind: 'json' },
        { key: 'rows', label: 'Table rows (JSON)', kind: 'json' },
        { key: 'gaps', label: 'Gap answer specs (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        if (!task.config || !Array.isArray(task.config.gaps) || !task.config.gaps.length) {
          return ['Fact file table needs gap answer specs.'];
        }
        return [];
      },
      grade: function (task, ans) {
        return gradeGapList((task.config && task.config.gaps) || [], ans);
      },
      formatShortKey: function (task) {
        return ((task.config && task.config.gaps) || []).map(function (g, i) {
          return (i + 1) + '. ' + (g.modelAnswer || (g.accepted || []).join(' / '));
        }).join(' | ');
      }
    },

    timeline_gaps: {
      type: 'timeline_gaps',
      label: 'Timeline (Gap-fill)',
      allowedModes: ['AUTO'],
      defaultConfig: { columns: [], gaps: [] },
      schema: [
        { key: 'columns', label: 'Timeline columns (JSON)', kind: 'json' },
        { key: 'gaps', label: 'Gap answer specs (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        if (!task.config || !Array.isArray(task.config.gaps) || !task.config.gaps.length) {
          return ['Timeline needs gap answer specs.'];
        }
        return [];
      },
      grade: function (task, ans) {
        return gradeGapList((task.config && task.config.gaps) || [], ans);
      },
      formatShortKey: function (task) {
        return ((task.config && task.config.gaps) || []).map(function (g, i) {
          return (i + 1) + '. ' + (g.modelAnswer || (g.accepted || []).join(' / '));
        }).join(' | ');
      }
    },

    binary_classify: {
      type: 'binary_classify',
      label: 'Classify (G / B Toggles)',
      allowedModes: ['AUTO'],
      defaultConfig: { introEn: '', introVi: '', labels: { A: 'G', B: 'B' }, items: [] },
      schema: [
        { key: 'introEn', label: 'Intro line (EN)', kind: 'text' },
        { key: 'introVi', label: 'Intro line (VI)', kind: 'text' },
        { key: 'labels', label: 'Button labels {A, B} (JSON)', kind: 'json' },
        { key: 'items', label: 'Action items with keys (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        const its = (task.config && task.config.items) || [];
        if (!its.length) return ['Classify task needs items.'];
        if (its.some(function (it) { return !it.key; })) return ['Every classify item must have a key.'];
        return [];
      },
      grade: function (task, ans) {
        const its = (task.config && task.config.items) || [];
        const a = ans || {};
        const items = {};
        let score = 0;
        its.forEach(function (it) {
          const given = String(a[it.id] || '').trim().toUpperCase();
          const ok = given === String(it.key).toUpperCase();
          if (ok) score++;
          items[it.id] = { correct: ok, given: given, expected: it.key };
        });
        return { score: score, maxScore: its.length, items: items };
      },
      formatShortKey: function (task) {
        return ((task.config && task.config.items) || []).map(function (it, i) {
          return (i + 1) + ' ' + it.key;
        }).join(' · ');
      }
    },

    select_and_explain: {
      type: 'select_and_explain',
      label: 'Select Options & Explain (Teacher Review)',
      allowedModes: ['REVIEW'],
      defaultConfig: { count: 2, options: [], exampleSentence: '', starter: '', mustContain: 'because', minWords: 6, sampleAnswers: [] },
      schema: [
        { key: 'count', label: 'Number of choices', kind: 'number' },
        { key: 'exampleSentence', label: 'Example sentence', kind: 'text' },
        { key: 'starter', label: 'Sentence starter', kind: 'text' },
        { key: 'mustContain', label: 'Soft check keyword', kind: 'text' },
        { key: 'minWords', label: 'Minimum words', kind: 'number' },
        { key: 'options', label: 'Selectable actions (JSON)', kind: 'json' },
        { key: 'sampleAnswers', label: 'Sample answers (JSON)', kind: 'json' }
      ],
      validate: function () { return []; },
      grade: function (task, ans) {
        const entries = (ans && Array.isArray(ans.entries)) ? ans.entries : [];
        const cnt = (task.config && task.config.count) || 2;
        const minW = (task.config && task.config.minWords) || 6;
        const chosen = entries.map(function (e) { return e.optionId; }).filter(Boolean);
        const unique = new Set(chosen).size === cnt;
        const textsOk = entries.length >= cnt && entries.every(function (e) { return countWords(e.text) >= minW; });
        return { score: 0, maxScore: task.points || 2, items: {}, completed: unique && textsOk };
      },
      formatShortKey: function () { return ''; }
    },

    listening_gaps: {
      type: 'listening_gaps',
      label: 'Listening Gap-fill',
      allowedModes: ['AUTO'],
      defaultConfig: { audioId: '', playLimit: 3, summaryTemplate: '', gaps: [] },
      schema: [
        { key: 'audioId', label: 'Audio ID', kind: 'text' },
        { key: 'playLimit', label: 'Play limit (0 = Unlimited)', kind: 'number' },
        { key: 'summaryTemplate', label: 'Summary template (use {{g1}}...)', kind: 'textarea' },
        { key: 'gaps', label: 'Gap answer specs (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        if (!task.config || !Array.isArray(task.config.gaps) || !task.config.gaps.length) {
          return ['Listening gap-fill needs gap answer specs.'];
        }
        return [];
      },
      grade: function (task, ans) {
        return gradeGapList((task.config && task.config.gaps) || [], ans);
      },
      formatShortKey: function (task) {
        return ((task.config && task.config.gaps) || []).map(function (g, i) {
          return '(' + (i + 1) + ') ' + (g.accepted || []).join(' / ');
        }).join(' · ');
      }
    },

    mcq_instant: {
      type: 'mcq_instant',
      label: 'Multiple Choice (Instant Check)',
      allowedModes: ['AUTO'],
      defaultConfig: { shuffleOptions: false, questions: [] },
      schema: [
        { key: 'shuffleOptions', label: 'Shuffle options (keep OFF for Task 4.2)', kind: 'boolean' },
        { key: 'questions', label: 'Questions (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        const qs = (task.config && task.config.questions) || [];
        const errs = [];
        if (!qs.length) errs.push('MCQ needs questions.');
        qs.forEach(function (q, idx) {
          if (!q.key) errs.push('MCQ Q' + (idx + 1) + ' missing key.');
          const texts = (q.options || []).map(function (o) { return normalizeUnicode(o.text).toLowerCase(); });
          if (new Set(texts).size !== texts.length) errs.push('MCQ Q' + (idx + 1) + ' has duplicate options.');
        });
        return errs;
      },
      grade: function (task, ans) {
        const qs = (task.config && task.config.questions) || [];
        const choices = (ans && ans.finalChoices) ? ans.finalChoices : (ans || {});
        const firsts = (ans && ans.firstChoices) ? ans.firstChoices : choices;
        const items = {};
        let score = 0;
        let firstTryCount = 0;
        qs.forEach(function (q) {
          const fin = String(choices[q.id] || '').toUpperCase();
          const fir = String(firsts[q.id] || '').toUpperCase();
          const ok = fin === String(q.key).toUpperCase();
          const firOk = fir === String(q.key).toUpperCase();
          if (ok) score++;
          if (firOk) firstTryCount++;
          items[q.id] = { correct: ok, firstTryCorrect: firOk, given: fin, expected: q.key };
        });
        return {
          score: score,
          maxScore: qs.length,
          firstTryCount: firstTryCount,
          items: items,
          completed: qs.every(function (q) { return Boolean(choices[q.id]); })
        };
      },
      formatShortKey: function (task) {
        return ((task.config && task.config.questions) || []).map(function (q, i) {
          return (i + 1) + ' ' + q.key;
        }).join(' · ');
      }
    },

    wordbank_verbs: {
      type: 'wordbank_verbs',
      label: 'Verb Form + Word Bank Chips',
      allowedModes: ['AUTO'],
      defaultConfig: { wordBank: [], sentences: [], extraWordPrompt: '', gaps: [] },
      schema: [
        { key: 'wordBank', label: 'Word bank chips (JSON)', kind: 'json' },
        { key: 'sentences', label: 'Sentences with {{gapId}} (JSON)', kind: 'json' },
        { key: 'extraWordPrompt', label: 'Extra word prompt', kind: 'text' },
        { key: 'gaps', label: 'Gap answer specs (JSON)', kind: 'json' }
      ],
      validate: function (task) {
        if (!task.config || !Array.isArray(task.config.gaps) || !task.config.gaps.length) {
          return ['Wordbank task needs gap answer specs.'];
        }
        return [];
      },
      grade: function (task, ans) {
        return gradeGapList((task.config && task.config.gaps) || [], ans);
      },
      formatShortKey: function (task) {
        return ((task.config && task.config.gaps) || []).map(function (g) {
          return g.label + ': ' + (g.accepted || []).join(' / ');
        }).join(' · ');
      }
    },

    live_speaking: {
      type: 'live_speaking',
      label: 'Live Speaking (Pairs + Rubric)',
      allowedModes: ['REVIEW'],
      defaultConfig: { questions: [], maxPrepWords: 12, allowPracticeAudio: true, selfCheckItems: [], rubric: [] },
      schema: [
        { key: 'maxPrepWords', label: 'Max words per prep note', kind: 'number' },
        { key: 'allowPracticeAudio', label: 'Allow practice recording', kind: 'boolean' },
        { key: 'questions', label: 'Interview questions (JSON)', kind: 'json' },
        { key: 'selfCheckItems', label: 'Self-check items (JSON)', kind: 'json' },
        { key: 'rubric', label: 'Rubric criteria (JSON)', kind: 'json' }
      ],
      validate: function () { return []; },
      grade: function (task, ans) {
        const sc = (ans && ans.selfCheck) || {};
        const checkedAny = Object.keys(sc).some(function (k) { return Boolean(sc[k]); });
        return { score: 0, maxScore: task.points || 9, items: {}, completed: Boolean(ans && (ans.submitted || checkedAny)) };
      },
      formatShortKey: function () { return ''; }
    },

    project_survey: {
      type: 'project_survey',
      label: 'Project 6.1: Survey & Chart',
      allowedModes: ['UNGRADED'],
      defaultConfig: { exampleQuestion: '', suggestedQuestions: [], rowCount: 4, minRespondents: 15 },
      schema: [
        { key: 'exampleQuestion', label: 'Example question', kind: 'text' },
        { key: 'rowCount', label: 'Number of editable rows', kind: 'number' },
        { key: 'minRespondents', label: 'Minimum students asked', kind: 'number' },
        { key: 'suggestedQuestions', label: 'Suggested questions (JSON)', kind: 'json' }
      ],
      validate: function () { return []; },
      grade: function (task, ans) { return { score: 0, maxScore: 0, items: {}, completed: Boolean(ans && ans.saved) }; },
      formatShortKey: function () { return ''; }
    },

    project_sort: {
      type: 'project_sort',
      label: 'Project 6.2: Sort Ideas',
      allowedModes: ['UNGRADED'],
      defaultConfig: { columns: [] },
      schema: [{ key: 'columns', label: 'Columns (JSON)', kind: 'json' }],
      validate: function () { return []; },
      grade: function (task, ans) { return { score: 0, maxScore: 0, items: {}, completed: Boolean(ans && ans.saved) }; },
      formatShortKey: function () { return ''; }
    },

    project_poster: {
      type: 'project_poster',
      label: 'Project 6.3: Poster/Leaflet & Submission',
      allowedModes: ['REVIEW'],
      defaultConfig: { requirements: [], usefulLanguage: [], checklist: [], rubric: [], maxFileMB: 10 },
      schema: [
        { key: 'requirements', label: 'Poster requirements (JSON)', kind: 'json' },
        { key: 'usefulLanguage', label: 'Useful language (JSON)', kind: 'json' },
        { key: 'checklist', label: 'Checklist items (JSON)', kind: 'json' },
        { key: 'rubric', label: 'Rubric criteria (JSON)', kind: 'json' },
        { key: 'maxFileMB', label: 'Max file size (MB)', kind: 'number' }
      ],
      validate: function () { return []; },
      grade: function (task, ans) { return { score: 0, maxScore: task.points || 20, items: {}, completed: Boolean(ans && ans.submitted) }; },
      formatShortKey: function () { return ''; }
    },

    project_peer: {
      type: 'project_peer',
      label: 'Project 6.4: Meet-up & Peer Feedback',
      allowedModes: ['UNGRADED'],
      defaultConfig: { rubric: [], anonymousToStudents: true },
      schema: [
        { key: 'anonymousToStudents', label: 'Anonymous to students', kind: 'boolean' },
        { key: 'rubric', label: 'Peer rubric criteria (JSON)', kind: 'json' }
      ],
      validate: function () { return []; },
      grade: function (task, ans) { return { score: 0, maxScore: 0, items: {}, completed: Boolean(ans && ans.ratedCount > 0) }; },
      formatShortKey: function () { return ''; }
    }
  };

  /* ========================================================================
   * 8. CONTENT VALIDATOR & STAGE UNLOCKING LOGIC (RULE 4.11)
   * ======================================================================== */
  function validateContent(content) {
    const errors = [];
    const warnings = [];
    if (!content || typeof content !== 'object') {
      return { valid: false, errors: ['Content is empty or invalid JSON.'], warnings: [] };
    }
    if (!content.unitId) errors.push('Missing unitId.');
    if (!content.meta || !content.meta.title) errors.push('Missing meta.title.');
    if (!Array.isArray(content.stages) || !content.stages.length) errors.push('No stages defined.');
    if (!Array.isArray(content.glossary) || !content.glossary.length) warnings.push('Glossary is empty.');

    const bannedRegex = /\b(exam[\s-]?style|reference)\b/i;

    (content.stages || []).forEach(function (stage) {
      const stagePicIds = new Set();
      if (stage.readingRef && Array.isArray(stage.readingRef.includePictures)) {
        stage.readingRef.includePictures.forEach(function (id) { stagePicIds.add(id); });
      }
      (stage.tasks || []).forEach(function (task) {
        const reg = TASK_REGISTRY[task.type];
        if (!reg) {
          errors.push('Task ' + task.id + ' uses unknown type: ' + task.type);
          return;
        }
        if (!task.instructionsEn || !task.instructionsEn.trim()) {
          errors.push('Task ' + task.id + ' has empty English instructions.');
        }
        if (bannedRegex.test((task.title || '') + ' ' + (task.purpose || '') + ' ' + (task.instructionsEn || ''))) {
          errors.push('Task ' + task.id + ' contains disallowed wording ("exam style" or "reference").');
        }
        if (task.purpose && task.instructionsEn && normalizeUnicode(task.purpose) === normalizeUnicode(task.instructionsEn)) {
          errors.push('Task ' + task.id + ' repeats the same sentence in purpose and instructions.');
        }
        if (reg.allowedModes.indexOf(task.gradingMode) === -1) {
          errors.push('Task ' + task.id + ' has invalid gradingMode ' + task.gradingMode + ' for type ' + task.type);
        }
        const tErrs = reg.validate(task);
        tErrs.forEach(function (e) { errors.push('Task ' + task.id + ': ' + e); });

        // Check picture references in split-screen stages
        if (stage.splitReading) {
          const picMention = (task.instructionsEn || '').match(/Picture\s+(\d+)/gi) || [];
          picMention.forEach(function (m) {
            const num = m.replace(/\D/g, '');
            if (!stagePicIds.has('pic' + num)) {
              warnings.push('Task ' + task.id + ' mentions ' + m + ' which is not included in stage splitReading.');
            }
          });
        }
      });
    });

    return { valid: errors.length === 0, errors: errors, warnings: warnings };
  }

  function isTaskCompleted(task, progRec, stageThreshold) {
    if (!progRec) return false;
    const st = progRec.status;
    if (st === 'done' || st === 'waiting_review' || st === 'feedback_ready') return true;
    if (task.gradingMode === 'AUTO') {
      const limit = Number(task.attemptLimit) || 0;
      if (limit > 0 && (Number(progRec.attemptsCount) || 0) >= limit) return true;
      if ((Number(progRec.attemptsCount) || 0) > 0 && progRec.maxScore > 0) {
        const pct = (Number(progRec.bestScore) / Number(progRec.maxScore)) * 100;
        if (pct >= (Number(stageThreshold) || 0)) return true;
      }
    }
    return false;
  }

  function isStageUnlocked(content, stageIndex, progressMap, stageOverrides) {
    if (stageIndex === 0) return true;
    const stages = (content && content.stages) || [];
    const targetStage = stages[stageIndex];
    if (!targetStage) return false;

    const override = stageOverrides && stageOverrides[targetStage.id];
    if (override === 'unlocked') return true;
    if (override === 'locked') return false;

    const prevStage = stages[stageIndex - 1];
    if (!prevStage) return true;
    const reqTasks = (prevStage.tasks || []).filter(function (t) { return t.required !== false; });
    if (!reqTasks.length) return true;

    return reqTasks.every(function (t) {
      return isTaskCompleted(t, progressMap[t.id], prevStage.unlockThreshold || 0);
    });
  }

  /* ========================================================================
   * 9. EXPOSE SHARED NAMESPACE
   * ======================================================================== */
  global.SharedApp = {
    APP_CONFIG: APP_CONFIG,
    escapeHtml: escapeHtml,
    normalizeUnicode: normalizeUnicode,
    titleCaseName: titleCaseName,
    computeStudentKey: computeStudentKey,
    getClientId: getClientId,
    makeIdempotencyKey: makeIdempotencyKey,
    formatDateDDMMYYYY: formatDateDDMMYYYY,
    formatDuration: formatDuration,
    countWords: countWords,
    deepClone: deepClone,
    API: API,
    AudioManager: AudioManager,
    normalizeAnswer: normalizeAnswer,
    levenshtein: levenshtein,
    gradeGapSpec: gradeGapSpec,
    gradeGapList: gradeGapList,
    highlightFirstOccurrences: highlightFirstOccurrences,
    TASK_REGISTRY: TASK_REGISTRY,
    validateContent: validateContent,
    isTaskCompleted: isTaskCompleted,
    isStageUnlocked: isStageUnlocked
  };
})(window);
