const CONVERSATION_STORAGE_KEY = 'minimi_conversation_id';

const EXAMPLE_PROMPTS = [
  'Compare current managed Postgres options for a small production app.',
  'On Monday we shortlisted 5 CRM tools for a 20-person sales team. Has any of them changed pricing or shipped something big since?',
  'What did I ask you on 3 November? Is your answer still correct today?',
];

function isSafeHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeRenderedHtml(html, domPurify) {
  let clean = html;
  if (domPurify && typeof domPurify.sanitize === 'function') {
    clean = domPurify.sanitize(clean, {
      ALLOWED_TAGS: [
        'p',
        'br',
        'strong',
        'em',
        'code',
        'pre',
        'ul',
        'ol',
        'li',
        'blockquote',
        'table',
        'thead',
        'tbody',
        'tr',
        'th',
        'td',
        'a',
        'h1',
        'h2',
        'h3',
        'h4',
      ],
      ALLOWED_ATTR: ['href', 'target', 'rel'],
      ALLOW_DATA_ATTR: false,
    });
  } else {
    clean = clean
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<\/?(?:iframe|object|embed|svg|math|form|input|button|img)[^>]*>/gi, '')
      .replace(/\son[a-z]{1,24}="[^"]*"/gi, '')
      .replace(/\son[a-z]{1,24}='[^']*'/gi, '')
      .replace(/\son[a-z]{1,24}=[^\s"'>]+/gi, '');
  }

  return clean.replace(/<a\b([^>]*)>/gi, (_m, rawAttrs) => {
    const dqMatch = /\bhref\s*=\s*"([^"]*)"/i.exec(rawAttrs);
    const sqMatch = /\bhref\s*=\s*'([^']*)'/i.exec(rawAttrs);
    const href = (dqMatch?.[1] ?? sqMatch?.[1] ?? '').trim();
    if (!isSafeHttpUrl(href)) {
      return '<a>';
    }
    return `<a href="${href.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">`;
  });
}

function linkifyCitationsInMarkdown(text, sources) {
  if (!Array.isArray(sources) || sources.length === 0) return text;
  const byId = new Map();
  for (const src of sources) {
    if (src && typeof src.id === 'string' && typeof src.url === 'string' && isSafeHttpUrl(src.url)) {
      byId.set(src.id, src.url);
    }
  }
  return text.replace(/\[(S\d+(?:\s*,\s*S\d+)*)\]/g, (full, inner) => {
    const parts = inner.split(',').map((p) => p.trim()).filter(Boolean);
    const linked = parts.map((id) => {
      const url = byId.get(id);
      return url ? `[[${id}]](${url})` : `[${id}]`;
    });
    return linked.length > 0 ? linked.join(' ') : full;
  });
}

export function renderSafeMarkdown(text, sources, libs) {
  const withCitations = linkifyCitationsInMarkdown(text, sources);
  const rawHtml =
    libs?.marked && typeof libs.marked.parse === 'function'
      ? libs.marked.parse(withCitations, { gfm: true, breaks: true })
      : withCitations
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/\n/g, '<br>');
  return sanitizeRenderedHtml(String(rawHtml), libs?.DOMPurify);
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  let eventName = 'message';
  const dataLines = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0) return null;
  const rawData = dataLines.join('\n');
  try {
    return { event: eventName, data: JSON.parse(rawData) };
  } catch {
    return { event: eventName, data: rawData };
  }
}

export async function consumeSseStream(reader, onEvent) {
  const decoder = new TextDecoder();
  let buffer = '';

  const flushCompleteBlocks = () => {
    const normalized = buffer.replace(/\r\n/g, '\n');
    const parts = normalized.split('\n\n');
    buffer = parts.pop() ?? '';
    for (const block of parts) {
      if (!block.trim()) continue;
      const parsed = parseSseBlock(block);
      if (parsed) onEvent(parsed);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    flushCompleteBlocks();
  }

  buffer += decoder.decode();
  flushCompleteBlocks();

  if (buffer.trim()) {
    const parsed = parseSseBlock(buffer);
    if (parsed) onEvent(parsed);
  }
}

function getOrCreateConversationId() {
  try {
    const saved = window.localStorage.getItem(CONVERSATION_STORAGE_KEY);
    if (saved && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(saved)) {
      return saved;
    }
  } catch {
    // Ignore storage unavailability
  }
  const fresh = crypto.randomUUID();
  try {
    window.localStorage.setItem(CONVERSATION_STORAGE_KEY, fresh);
  } catch {
    // Ignore storage unavailability
  }
  return fresh;
}

function createNewConversationId() {
  const fresh = crypto.randomUUID();
  try {
    window.localStorage.setItem(CONVERSATION_STORAGE_KEY, fresh);
  } catch {
    // Ignore storage unavailability
  }
  return fresh;
}

function formatShortTime(date) {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateOnly(iso) {
  return typeof iso === 'string' ? iso.slice(0, 10) : '';
}

function initChatApp(libs) {
  const messagesEl = document.getElementById('messages');
  const formEl = document.getElementById('chat-form');
  const inputEl = document.getElementById('prompt-input');
  const sendBtn = document.getElementById('send-btn');
  const stopBtn = document.getElementById('stop-btn');
  const newChatBtn = document.getElementById('new-chat-btn');
  const statusBar = document.getElementById('status-bar');
  const statusText = document.getElementById('status-text');
  const errorBanner = document.getElementById('error-banner');
  const errorText = document.getElementById('error-text');
  const errorDismissBtn = document.getElementById('error-dismiss-btn');
  const tzLabel = document.getElementById('tz-label');
  const agentStatePill = document.getElementById('agent-state-pill');

  const userTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  tzLabel.textContent = userTimeZone;

  let conversationId = getOrCreateConversationId();
  let activeAbortController = null;
  let isBusy = false;
  let elapsedTimer = null;
  let currentStatusText = 'Working...';
  let turnStartMs = 0;

  function resizeComposer() {
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(180, Math.max(48, inputEl.scrollHeight))}px`;
  }

  function showError(message) {
    if (!message) {
      errorBanner.hidden = true;
      errorText.textContent = '';
      return;
    }
    errorBanner.hidden = false;
    errorText.textContent = message;
  }

  function formatElapsed() {
    return `${((Date.now() - turnStartMs) / 1000).toFixed(1)}s`;
  }

  function updateStatusDisplay(status, activeStepEl) {
    currentStatusText = status;
    const elapsed = formatElapsed();
    statusText.textContent = `${currentStatusText} · ${elapsed}`;
    if (activeStepEl) {
      activeStepEl.textContent = `▸ ${currentStatusText} (${elapsed})`;
    }
  }

  function setBusy(busy, status = 'Working...') {
    isBusy = busy;
    sendBtn.disabled = busy;
    newChatBtn.disabled = busy;
    statusBar.hidden = !busy;
    if (agentStatePill) {
      agentStatePill.textContent = busy ? 'Working' : 'Ready';
      agentStatePill.dataset.state = busy ? 'working' : 'idle';
    }
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    if (busy) {
      turnStartMs = Date.now();
      currentStatusText = status;
      statusText.textContent = `${status} · 0.0s`;
    } else {
      statusText.textContent = status;
    }
  }

  function renderEmptyState() {
    messagesEl.innerHTML = '';
    const wrapper = document.createElement('div');
    wrapper.className = 'empty-state';

    const title = document.createElement('p');
    title.className = 'empty-title';
    title.textContent = 'Web research agent with date-aware recall';
    wrapper.appendChild(title);

    const intro = document.createElement('p');
    intro.className = 'empty-subtitle';
    intro.textContent =
      'Local history starts empty. Ask a question, recall a past date, or try an example below:';
    wrapper.appendChild(intro);

    const list = document.createElement('div');
    list.className = 'example-list';
    for (const example of EXAMPLE_PROMPTS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'example-btn';

      const label = document.createElement('span');
      label.textContent = example;
      const arrow = document.createElement('span');
      arrow.className = 'example-arrow';
      arrow.textContent = '→';
      btn.append(label, arrow);

      btn.addEventListener('click', () => {
        inputEl.value = example;
        resizeComposer();
        inputEl.focus();
      });
      list.appendChild(btn);
    }
    wrapper.appendChild(list);
    messagesEl.appendChild(wrapper);
  }

  function clearEmptyState() {
    const empty = messagesEl.querySelector('.empty-state');
    if (empty) empty.remove();
  }

  function appendMessageElement(role, initialText = '') {
    clearEmptyState();
    const article = document.createElement('article');
    article.className = role === 'you' ? 'message message-user' : 'message message-agent';

    const header = document.createElement('div');
    header.className = 'message-header';

    const roleSpan = document.createElement('span');
    roleSpan.className = 'message-role';
    roleSpan.textContent = role;

    const timeSpan = document.createElement('span');
    timeSpan.textContent = formatShortTime(new Date());

    header.append(roleSpan, timeSpan);

    const body = document.createElement('div');
    body.className = 'message-body';
    if (initialText) {
      body.textContent = initialText;
    }

    const sourcesBox = document.createElement('div');
    sourcesBox.className = 'sources-box';
    sourcesBox.hidden = true;

    const footer = document.createElement('div');
    footer.className = 'turn-footer';
    footer.hidden = role === 'you';

    const meta = document.createElement('div');
    meta.className = 'turn-meta';

    footer.appendChild(meta);

    if (role === 'agent') {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost';
      copyBtn.textContent = 'Copy';
      copyBtn.hidden = true;
      copyBtn.addEventListener('click', () => {
        const plain = copyBtn.dataset.copyText || body.textContent || '';
        if (!plain || !navigator.clipboard) return;
        navigator.clipboard.writeText(plain).then(() => {
          copyBtn.textContent = 'Copied';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1400);
        }).catch(() => undefined);
      });
      footer.appendChild(copyBtn);
      article.append(header, body, sourcesBox, footer);
      messagesEl.appendChild(article);
      article.scrollIntoView({ block: 'end' });
      return { article, body, sourcesBox, meta, footer, copyBtn };
    }

    article.append(header, body);
    messagesEl.appendChild(article);
    article.scrollIntoView({ block: 'end' });

    return { article, body, sourcesBox, meta, footer, copyBtn: null };
  }

  function renderSources(sourcesBox, sources) {
    if (!sources || sources.length === 0) {
      sourcesBox.hidden = true;
      sourcesBox.innerHTML = '';
      return;
    }
    const existingDetails = sourcesBox.querySelector('.sources-details');
    const wasOpen = existingDetails ? existingDetails.hasAttribute('open') : false;

    sourcesBox.hidden = false;
    sourcesBox.innerHTML = '';

    const details = document.createElement('details');
    details.className = 'sources-details';
    if (wasOpen) {
      details.setAttribute('open', '');
    }

    const summary = document.createElement('summary');
    summary.className = 'sources-summary';
    summary.textContent = `Sources (${sources.length})`;

    const list = document.createElement('ul');
    list.className = 'sources-list';

    for (const src of sources) {
      if (!isSafeHttpUrl(src.url)) continue;
      const li = document.createElement('li');

      const idText = document.createTextNode(`[${src.id}] `);
      const link = document.createElement('a');
      link.href = src.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = src.title || src.domain;

      const meta = document.createElement('span');
      meta.className = 'source-meta';
      const pub = src.publishedDate ? ` · published ${src.publishedDate}` : '';
      meta.textContent = ` (${src.domain}${pub} · retrieved ${formatDateOnly(src.retrievedAt)})`;

      li.append(idText, link, meta);
      list.appendChild(li);
    }

    details.append(summary, list);
    sourcesBox.appendChild(details);
  }

  function createTraceView(bodyEl) {
    const traceEl = document.createElement('div');
    traceEl.className = 'progress-trace';
    bodyEl.innerHTML = '';
    bodyEl.appendChild(traceEl);

    const steps = [];
    let activeStepEl = null;

    const pushStep = (label) => {
      if (steps[steps.length - 1] === label) return;
      if (activeStepEl) {
        activeStepEl.className = '';
        activeStepEl.textContent = `✓ ${steps[steps.length - 1]}`;
      }
      steps.push(label);
      const line = document.createElement('div');
      line.className = 'progress-step-active';
      line.textContent = `▸ ${label} (${formatElapsed()})`;
      traceEl.appendChild(line);
      activeStepEl = line;
    };

    return {
      pushStep,
      getActiveEl: () => activeStepEl,
    };
  }

  function applyDoneEvent(assistantUi, data, turnSources, draftText) {
    const finalText = typeof data.finalText === 'string' ? data.finalText : draftText;
    const citations =
      Array.isArray(data.citations) && data.citations.length > 0 ? data.citations : turnSources;
    assistantUi.body.innerHTML = renderSafeMarkdown(finalText, turnSources, libs);
    renderSources(assistantUi.sourcesBox, turnSources);
    const totalSec = ((data.timings?.totalMs ?? 0) / 1000).toFixed(1);
    const searches = data.searches ?? 0;
    const searchLabel = searches === 1 ? 'search' : 'searches';
    assistantUi.meta.textContent = `${searches} ${searchLabel} · ${totalSec}s · ${citations.length} cited`;
    assistantUi.footer.hidden = false;
    if (assistantUi.copyBtn && finalText) {
      assistantUi.copyBtn.dataset.copyText = finalText;
      assistantUi.copyBtn.hidden = false;
    }
  }

  function handleStreamEvent(evt, state) {
    if (evt.event === 'status' && evt.data?.text) {
      if (!state.draftText) state.trace.pushStep(evt.data.text);
      updateStatusDisplay(evt.data.text, state.draftText ? null : state.trace.getActiveEl());
      if (evt.data.text.startsWith('Search unavailable:')) {
        showError(evt.data.text);
      }
      return;
    }
    if (evt.event === 'source' && evt.data?.id) {
      state.turnSources.push(evt.data);
      renderSources(state.assistantUi.sourcesBox, state.turnSources);
      return;
    }
    if (evt.event === 'text' && typeof evt.data?.delta === 'string') {
      state.draftText += evt.data.delta;
      state.assistantUi.body.innerHTML = renderSafeMarkdown(state.draftText, state.turnSources, libs);
      state.assistantUi.article.scrollIntoView({ block: 'end' });
      return;
    }
    if (evt.event === 'done' && evt.data) {
      applyDoneEvent(state.assistantUi, evt.data, state.turnSources, state.draftText);
      return;
    }
    if (evt.event === 'error' && evt.data?.message) {
      showError(evt.data.message);
    }
  }

  async function submitMessage(rawMessage) {
    const message = rawMessage.trim();
    if (!message || isBusy) return;

    showError('');
    inputEl.value = '';
    resizeComposer();
    appendMessageElement('you', message);
    const assistantUi = appendMessageElement('agent', '');

    const controller = new AbortController();
    activeAbortController = controller;
    setBusy(true, 'Connecting...');

    const streamState = {
      assistantUi,
      trace: createTraceView(assistantUi.body),
      draftText: '',
      turnSources: [],
    };
    streamState.trace.pushStep('Connecting...');
    elapsedTimer = setInterval(() => {
      updateStatusDisplay(
        currentStatusText,
        streamState.draftText ? null : streamState.trace.getActiveEl()
      );
    }, 200);

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          conversationId,
          timeZone: userTimeZone,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errPayload = await response.json().catch(() => ({}));
        const errMessage = errPayload.error || `Request failed (${response.status})`;
        showError(errMessage);
        assistantUi.body.textContent = 'Unable to complete request.';
        return;
      }

      if (!response.body) {
        showError('Streaming response body unavailable.');
        return;
      }

      const reader = response.body.getReader();
      await consumeSseStream(reader, (evt) => handleStreamEvent(evt, streamState));
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        if (!streamState.draftText) {
          assistantUi.body.textContent = 'Stopped before response text arrived.';
        }
        assistantUi.footer.hidden = false;
        assistantUi.meta.textContent = 'Stopped by user (partial response excluded from recall).';
      } else {
        const msg = error instanceof Error ? error.message : 'Network error.';
        showError(msg);
      }
    } finally {
      activeAbortController = null;
      setBusy(false);
    }
  }

  formEl.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitMessage(inputEl.value);
  });

  inputEl.addEventListener('input', resizeComposer);

  inputEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submitMessage(inputEl.value);
    }
  });

  errorDismissBtn.addEventListener('click', () => {
    showError('');
  });

  stopBtn.addEventListener('click', () => {
    if (activeAbortController) {
      activeAbortController.abort();
    }
  });

  newChatBtn.addEventListener('click', () => {
    if (isBusy) return;
    conversationId = createNewConversationId();
    showError('');
    renderEmptyState();
    inputEl.focus();
  });

  renderEmptyState();

  fetch('/api/health')
    .then((res) => (res.ok ? res.json() : null))
    .then((health) => {
      if (!health) return;
      const searchLabel = health.searchConfigured ? 'Search: Exa ready' : 'Search: unconfigured';
      tzLabel.textContent = `${userTimeZone} · ${searchLabel}`;
      const notices = [];
      if (!health.modelConfigured) {
        notices.push('Model key missing: set GEMINI_API_KEY or ANTHROPIC_API_KEY in .env.');
      }
      if (!health.searchConfigured) {
        notices.push('Web search disabled: set EXA_API_KEY in .env and restart to search live pages.');
      }
      if (notices.length > 0) {
        showError(notices.join(' '));
      }
    })
    .catch(() => undefined);
}

if (typeof document !== 'undefined') {
  Promise.all([import('/vendor/marked.esm.js'), import('/vendor/purify.es.mjs')])
    .then(([markedMod, purifyMod]) => {
      initChatApp({
        marked: markedMod.marked,
        DOMPurify: purifyMod.default,
      });
    })
    .catch(() => {
      initChatApp({});
    });
}

