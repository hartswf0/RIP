(function () {
  'use strict';

  const DEFAULTS = {
    provider: 'auto',            // auto | local | openai
    local_backend: 'ollama',     // ollama | openai_compat | auto
    local_base_url: 'http://localhost:11434',
    local_api_key: '',
    local_model: 'llama3',
    openai_base_url: 'https://api.openai.com/v1',
    openai_model: 'gpt-4o-mini',
    gemini_base_url: 'https://generativelanguage.googleapis.com/v1beta',
    gemini_model: 'gemini-2.5-flash',
    gemini_api_key: '',
    timeout_ms: 30000
  };
  const OVERRIDE_STORAGE_KEY = 'RIPPLES_LLM_CONFIG_OVERRIDE';

  let configPromise = null;
  let configCache = null;

  function readOverride() {
    try {
      const raw = window.localStorage.getItem(OVERRIDE_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return sanitizeOverride(parsed);
    } catch (err) {
      console.warn('[RIPPLES_LLM] failed to read override config:', err);
      return {};
    }
  }

  function sanitizeOverride(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    const allow = [
      'provider',
      'local_backend',
      'local_base_url',
      'local_api_key',
      'local_model',
      'openai_base_url',
      'openai_model',
      'openai_api_key',
      'gemini_base_url',
      'gemini_model',
      'gemini_api_key',
      'timeout_ms'
    ];
    allow.forEach((k) => {
      if (obj[k] == null) return;
      out[k] = typeof obj[k] === 'string' ? obj[k].trim() : obj[k];
    });
    return out;
  }

  function writeOverride(partial, options) {
    const replace = !!(options && options.replace);
    const clearEmpty = options && options.clearEmpty !== false;
    const prev = replace ? {} : readOverride();
    const next = Object.assign({}, prev, sanitizeOverride(partial || {}));
    if (clearEmpty) {
      Object.keys(next).forEach((k) => {
        if (next[k] === '' || next[k] == null) delete next[k];
      });
    }
    try {
      window.localStorage.setItem(OVERRIDE_STORAGE_KEY, JSON.stringify(next));
    } catch (err) {
      console.warn('[RIPPLES_LLM] failed to write override config:', err);
      throw err;
    }
    configCache = null;
    configPromise = null;
    return next;
  }

  function clearOverride() {
    try {
      window.localStorage.removeItem(OVERRIDE_STORAGE_KEY);
    } catch (err) {
      console.warn('[RIPPLES_LLM] failed to clear override config:', err);
    }
    configCache = null;
    configPromise = null;
  }

  function parseConfig(text) {
    const out = Object.assign({}, DEFAULTS);
    if (!text) return out;

    const lines = String(text).split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('```')) continue;
      if (line.startsWith('<!--') || line.startsWith('-->')) continue;
      if (line.startsWith('#')) continue;
      if (line.startsWith('//')) continue;

      // Backward compatibility: a raw `sk-...` line means OpenAI key.
      if (!line.includes('=') && /^sk-[A-Za-z0-9._-]+/.test(line)) {
        out.openai_api_key = line;
        continue;
      }

      const idx = line.indexOf('=');
      if (idx === -1) continue;
      const k = line.slice(0, idx).trim().toLowerCase();
      const v = stripQuotes(line.slice(idx + 1).trim());
      if (!k) continue;
      out[k] = v;
    }

    if (typeof out.provider === 'string') out.provider = out.provider.toLowerCase();
    if (typeof out.local_backend === 'string') out.local_backend = out.local_backend.toLowerCase();
    return out;
  }

  function stripQuotes(v) {
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      return v.slice(1, -1);
    }
    return v;
  }

  async function loadConfig(force) {
    if (!force && configCache) return configCache;
    if (!force && configPromise) return configPromise;

    configPromise = (async () => {
      try {
        const res = await fetch('api.md', { cache: 'no-store' });
        if (!res.ok) throw new Error('api.md HTTP ' + res.status);
        const text = await res.text();
        configCache = Object.assign({}, parseConfig(text), readOverride());
      } catch (err) {
        console.warn('[RIPPLES_LLM] api.md not loaded, using defaults:', err);
        configCache = Object.assign({}, DEFAULTS, readOverride());
      }
      return configCache;
    })();

    return configPromise;
  }

  function normalizeMessages(opts) {
    const messages = [];
    if (opts && Array.isArray(opts.messages) && opts.messages.length) {
      return opts.messages.map((m) => ({ role: m.role, content: m.content }));
    }
    if (opts && opts.system) messages.push({ role: 'system', content: String(opts.system) });
    if (opts && Array.isArray(opts.history) && opts.history.length) {
      opts.history.forEach((m) => {
        if (!m || !m.role) return;
        if (m.content == null && m.text != null) {
          messages.push({ role: m.role, content: String(m.text) });
        } else if (m.content != null) {
          messages.push({ role: m.role, content: String(m.content) });
        }
      });
    }
    if (opts && opts.prompt != null) messages.push({ role: 'user', content: String(opts.prompt) });
    return messages;
  }

  function normalizeProvider(config, requested) {
    const p = (requested || config.provider || 'auto').toLowerCase();
    if (['local', 'openai', 'gemini', 'auto'].includes(p)) return p;
    return 'auto';
  }

  function withTimeout(promise, ms, label) {
    if (!ms || !Number.isFinite(ms)) return promise;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error((label || 'LLM request') + ' timed out after ' + ms + 'ms')), ms);
    });
    return Promise.race([promise.finally(() => clearTimeout(timer)), timeout]);
  }

  async function chat(opts) {
    const config = await loadConfig();
    const messages = normalizeMessages(opts || {});
    const json = !!(opts && opts.json);
    const requestedProvider = opts && opts.provider;
    const provider = normalizeProvider(config, requestedProvider);
    const timeoutMs = Number((opts && opts.timeout_ms) || config.timeout_ms || DEFAULTS.timeout_ms);

    const attempts = [];
    if (provider === 'auto') {
      attempts.push('local');
      attempts.push('openai');
    } else {
      attempts.push(provider);
    }

    let lastErr = null;
    for (const p of attempts) {
      try {
        if (p === 'local') {
          const localResp = await withTimeout(callLocal(messages, json, opts || {}, config), timeoutMs, 'Local LLM');
          return Object.assign({ provider: 'local' }, localResp);
        }
        if (p === 'openai') {
          const openaiResp = await withTimeout(callOpenAI(messages, json, opts || {}, config), timeoutMs, 'OpenAI');
          return Object.assign({ provider: 'openai' }, openaiResp);
        }
        if (p === 'gemini') {
          const geminiResp = await withTimeout(callGemini(messages, json, opts || {}, config), timeoutMs, 'Gemini');
          return Object.assign({ provider: 'gemini' }, geminiResp);
        }
      } catch (err) {
        lastErr = err;
        console.warn('[RIPPLES_LLM] provider attempt failed:', p, err);
      }
    }
    throw lastErr || new Error('No LLM provider available');
  }

  async function callLocal(messages, json, opts, config) {
    const backend = (opts.local_backend || config.local_backend || 'ollama').toLowerCase();
    if (backend === 'auto') {
      try {
        return await callLocalOpenAICompat(messages, json, opts, config);
      } catch (err) {
        return await callOllama(messages, json, opts, config);
      }
    }
    if (backend === 'openai_compat') return callLocalOpenAICompat(messages, json, opts, config);
    return callOllama(messages, json, opts, config);
  }

  async function callOllama(messages, json, opts, config) {
    const base = String(opts.local_base_url || config.local_base_url || DEFAULTS.local_base_url).replace(/\/+$/, '');
    const model = opts.model || opts.local_model || config.local_model || DEFAULTS.local_model;
    const res = await fetch(base + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model,
        messages: messages,
        stream: false,
        format: json ? 'json' : undefined
      })
    });
    if (!res.ok) throw new Error('Ollama HTTP ' + res.status);
    const data = await res.json();
    const text = data && data.message && data.message.content ? String(data.message.content).trim() : '';
    if (!text) throw new Error('Ollama returned empty content');
    return { text: text, model: model, raw: data, backend: 'ollama' };
  }

  async function callLocalOpenAICompat(messages, json, opts, config) {
    const rawBase = String(opts.local_base_url || config.local_base_url || DEFAULTS.local_base_url).replace(/\/+$/, '');
    const base = rawBase.endsWith('/v1') ? rawBase : rawBase + '/v1';
    const model = opts.model || opts.local_model || config.local_model || DEFAULTS.local_model;
    const requestMessages = json ? ensureJsonResponseMessages(messages) : messages;
    const body = {
      model: model,
      messages: requestMessages
    };
    if (opts.temperature != null) body.temperature = opts.temperature;
    if (json) body.response_format = { type: 'json_object' };

    const localApiKey = opts.local_api_key || config.local_api_key;
    const headers = { 'Content-Type': 'application/json' };
    if (localApiKey) headers['Authorization'] = 'Bearer ' + localApiKey;

    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error('Local OpenAI-compatible HTTP ' + res.status);
    const data = await res.json();
    const text = extractOpenAIContent(data);
    return { text: text, model: model, raw: data, backend: 'openai_compat' };
  }

  async function callOpenAI(messages, json, opts, config) {
    const apiKey = opts.openai_api_key || config.openai_api_key;
    if (!apiKey) throw new Error('Missing OPENAI_API_KEY in api.md');

    const base = String(opts.openai_base_url || config.openai_base_url || DEFAULTS.openai_base_url).replace(/\/+$/, '');
    const model = opts.model || opts.openai_model || config.openai_model || DEFAULTS.openai_model;
    const requestMessages = json ? ensureJsonResponseMessages(messages) : messages;
    const body = {
      model: model,
      messages: requestMessages
    };
    if (opts.temperature != null) body.temperature = opts.temperature;
    if (json) body.response_format = { type: 'json_object' };

    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errText = await safeText(res);
      throw new Error('OpenAI HTTP ' + res.status + (errText ? ' :: ' + errText.slice(0, 200) : ''));
    }
    const data = await res.json();
    const text = extractOpenAIContent(data);
    return { text: text, model: model, raw: data };
  }

  async function callGemini(messages, json, opts, config) {
    const apiKey = opts.gemini_api_key || config.gemini_api_key || window.GEMINI_API_KEY || '';
    if (!apiKey) throw new Error('Missing GEMINI_API_KEY (api.md, override, or window.GEMINI_API_KEY)');

    const base = String(opts.gemini_base_url || config.gemini_base_url || DEFAULTS.gemini_base_url).replace(/\/+$/, '');
    const model = opts.model || opts.gemini_model || config.gemini_model || DEFAULTS.gemini_model;
    const split = splitSystemAndPrompt(messages);
    const generationConfig = {};
    if (opts.temperature != null) generationConfig.temperature = opts.temperature;
    if (json) generationConfig.responseMimeType = 'application/json';

    const body = {
      contents: [
        {
          role: 'user',
          parts: [{ text: split.prompt || 'Respond briefly.' }]
        }
      ]
    };
    if (split.system) {
      body.systemInstruction = {
        parts: [{ text: split.system }]
      };
    }
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

    const url = base + '/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errText = await safeText(res);
      throw new Error('Gemini HTTP ' + res.status + (errText ? ' :: ' + errText.slice(0, 200) : ''));
    }
    const data = await res.json();
    const text = extractGeminiContent(data);
    return { text: text, model: model, raw: data };
  }

  function extractOpenAIContent(data) {
    const choice = data && data.choices && data.choices[0];
    const msg = choice && choice.message;
    const content = msg && msg.content;

    if (typeof content === 'string') {
      const trimmed = content.trim();
      if (!trimmed) throw new Error('Empty chat completion content');
      return trimmed;
    }

    if (Array.isArray(content)) {
      const joined = content
        .map((part) => {
          if (!part) return '';
          if (typeof part === 'string') return part;
          if (part.text) return part.text;
          return '';
        })
        .join('')
        .trim();
      if (!joined) throw new Error('Empty structured chat completion content');
      return joined;
    }

    throw new Error('Unsupported chat completion content shape');
  }

  function ensureJsonResponseMessages(messages) {
    const base = Array.isArray(messages)
      ? messages.map((m) => ({ role: m && m.role ? m.role : 'user', content: String(m && m.content != null ? m.content : '') }))
      : [];
    const hasJsonWord = base.some((m) => /json/i.test(String(m.content || '')));
    if (hasJsonWord) return base;

    const instruction = 'Return valid JSON only. Do not include markdown fences. json';
    const firstSystemIdx = base.findIndex((m) => String(m.role || '').toLowerCase() === 'system');
    if (firstSystemIdx !== -1) {
      base[firstSystemIdx] = Object.assign({}, base[firstSystemIdx], {
        content: String(base[firstSystemIdx].content || '') + '\n\n' + instruction
      });
      return base;
    }
    base.unshift({ role: 'system', content: instruction });
    return base;
  }

  function splitSystemAndPrompt(messages) {
    let system = '';
    const transcript = [];
    (messages || []).forEach((m) => {
      if (!m || m.content == null) return;
      const role = String(m.role || 'user').toLowerCase();
      const content = String(m.content);
      if (!content.trim()) return;
      if (role === 'system') {
        system += (system ? '\n\n' : '') + content;
        return;
      }
      const label = role === 'assistant' ? 'Assistant' : 'User';
      transcript.push(label + ': ' + content);
    });
    return {
      system: system.trim(),
      prompt: transcript.join('\n\n').trim()
    };
  }

  function extractGeminiContent(data) {
    const cand = data && data.candidates && data.candidates[0];
    const content = cand && cand.content;
    const parts = content && content.parts;
    if (!Array.isArray(parts) || !parts.length) {
      throw new Error('Gemini returned no content parts');
    }
    const text = parts.map((p) => (p && typeof p.text === 'string') ? p.text : '').join('').trim();
    if (!text) throw new Error('Gemini returned empty text');
    return text;
  }

  async function safeText(res) {
    try { return await res.text(); } catch (_) { return ''; }
  }

  function extractJson(text) {
    const cleaned = String(text || '').replace(/```json|```/gi, '').trim();
    try {
      return JSON.parse(cleaned);
    } catch (_) {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start !== -1 && end !== -1 && end > start) {
        return JSON.parse(cleaned.slice(start, end + 1));
      }
      throw new Error('Failed to parse JSON response');
    }
  }

  async function chatText(opts) {
    const out = await chat(Object.assign({}, opts, { json: false }));
    return out.text;
  }

  async function chatTextResponse(opts) {
    return chat(Object.assign({}, opts, { json: false }));
  }

  async function chatJSON(opts) {
    const out = await chat(Object.assign({}, opts, { json: true }));
    return extractJson(out.text);
  }

  async function testProvider(provider, opts) {
    const system = 'Reply very briefly.';
    const prompt = (opts && opts.prompt) || 'Respond with exactly: OK';
    return chat({
      provider: provider || 'auto',
      system: system,
      prompt: prompt,
      json: false,
      timeout_ms: (opts && opts.timeout_ms) || 10000
    });
  }

  async function testOpenAIKey(opts) {
    const config = await loadConfig();
    const apiKey = (opts && opts.openai_api_key) || config.openai_api_key;
    if (!apiKey) throw new Error('Missing OPENAI_API_KEY (api.md or override)');
    const base = String((opts && opts.openai_base_url) || config.openai_base_url || DEFAULTS.openai_base_url).replace(/\/+$/, '');
    const res = await withTimeout(fetch(base + '/models', {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + apiKey }
    }), ((opts && opts.timeout_ms) || 10000), 'OpenAI key test');
    if (!res.ok) {
      const errText = await safeText(res);
      throw new Error('OpenAI key test HTTP ' + res.status + (errText ? ' :: ' + errText.slice(0, 200) : ''));
    }
    const data = await res.json();
    const count = Array.isArray(data && data.data) ? data.data.length : 0;
    return { ok: true, count: count, base: base };
  }

  async function testGeminiKey(opts) {
    const config = await loadConfig();
    const apiKey = (opts && opts.gemini_api_key) || config.gemini_api_key || window.GEMINI_API_KEY || '';
    if (!apiKey) throw new Error('Missing GEMINI_API_KEY (api.md or override)');
    const base = String((opts && opts.gemini_base_url) || config.gemini_base_url || DEFAULTS.gemini_base_url).replace(/\/+$/, '');
    const url = base + '/models?key=' + encodeURIComponent(apiKey);
    const res = await withTimeout(fetch(url, { method: 'GET' }), ((opts && opts.timeout_ms) || 10000), 'Gemini key test');
    if (!res.ok) {
      const errText = await safeText(res);
      throw new Error('Gemini key test HTTP ' + res.status + (errText ? ' :: ' + errText.slice(0, 200) : ''));
    }
    const data = await res.json();
    const count = Array.isArray(data && data.models) ? data.models.length : 0;
    return { ok: true, count: count, base: base };
  }

  async function testLocalEndpoint(opts) {
    const config = await loadConfig();
    const backend = ((opts && opts.local_backend) || config.local_backend || 'auto').toLowerCase();
    const base = String((opts && opts.local_base_url) || config.local_base_url || DEFAULTS.local_base_url).replace(/\/+$/, '');

    if (backend === 'ollama' || backend === 'auto') {
      try {
        const r = await withTimeout(fetch(base + '/api/tags'), ((opts && opts.timeout_ms) || 5000), 'Ollama tags test');
        if (r.ok) {
          const data = await r.json();
          const count = Array.isArray(data && data.models) ? data.models.length : 0;
          return { ok: true, backend: 'ollama', count, base };
        }
      } catch (err) {
        if (backend === 'ollama') throw err;
      }
    }

    const compatBase = base.endsWith('/v1') ? base : base + '/v1';
    const headers = {};
    const localApiKey = (opts && opts.local_api_key) || config.local_api_key;
    if (localApiKey) headers['Authorization'] = 'Bearer ' + localApiKey;
    const r = await withTimeout(fetch(compatBase + '/models', { headers }), ((opts && opts.timeout_ms) || 5000), 'Local OpenAI-compatible test');
    if (!r.ok) {
      const errText = await safeText(r);
      throw new Error('Local endpoint test HTTP ' + r.status + (errText ? ' :: ' + errText.slice(0, 200) : ''));
    }
    const data = await r.json();
    const count = Array.isArray(data && data.data) ? data.data.length : 0;
    return { ok: true, backend: 'openai_compat', count, base: compatBase };
  }

  window.RIPPLES_LLM = {
    defaults: Object.assign({}, DEFAULTS),
    loadConfig: loadConfig,
    parseConfig: parseConfig,
    getConfigOverride: readOverride,
    setConfigOverride: writeOverride,
    clearConfigOverride: clearOverride,
    chat: chat,
    chatText: chatText,
    chatTextResponse: chatTextResponse,
    chatJSON: chatJSON,
    extractJson: extractJson,
    testProvider: testProvider,
    testOpenAIKey: testOpenAIKey,
    testGeminiKey: testGeminiKey,
    testLocalEndpoint: testLocalEndpoint
  };
})();
