/* SkidChat — one-on-one chat with Skid (AI) */
(function () {
  'use strict';

  const { $, setAccent, formatTime, randomId } = window.SK;

  setAccent(document.documentElement, '#8b5cf6');

  const AI_UID = 'skid-ai';
  const AI_NAME = 'Skid';
  const MAX_STORED = 80;
  const CONTEXT_TURNS = 12;

  const wrap = $('#skidWrap');
  const messagesEl = $('#skidMessages');
  const welcomeEl = $('#skidWelcome');
  const promptsEl = $('#skidPrompts');
  const typingEl = $('#skidTyping');
  const form = $('#skidForm');
  const input = $('#skidInput');
  const sendBtn = $('#skidSend');
  const newChatBtn = $('#newChatBtn');
  const toastEl = $('#toast');

  let messages = [];
  let busy = false;
  let lastRendered = null;
  let toastTimer = null;

  /* ------------------------------------------------------------------ */
  /* Identity + storage (conversation stays in this browser)             */
  /* ------------------------------------------------------------------ */

  function getUid() {
    try {
      let uid = localStorage.getItem('skidchat:uid');
      if (!uid || !/^[a-z0-9]{8,32}$/.test(uid)) {
        uid = randomId(12);
        localStorage.setItem('skidchat:uid', uid);
      }
      return uid;
    } catch (_) {
      return randomId(12);
    }
  }

  const UID = getUid();
  const STORE_KEY = 'skidchat:skid:' + UID;

  function loadMessages() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .map((m) => ({ role: m.role, content: m.content.slice(0, 4000), ts: Number(m.ts) || Date.now() }))
        .slice(-MAX_STORED);
    } catch (_) {
      return [];
    }
  }

  function saveMessages() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(messages.slice(-MAX_STORED)));
    } catch (_) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */

  function scrollToBottom(smooth) {
    wrap.scrollTo({ top: wrap.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }

  function updateEmptyState() {
    const empty = messages.length === 0;
    welcomeEl.hidden = !empty;
    promptsEl.hidden = !empty;
  }

  function removeDynamic() {
    Array.from(messagesEl.children).forEach((el) => {
      if (el !== welcomeEl && el !== promptsEl) el.remove();
    });
  }

  function removeErrors() {
    messagesEl.querySelectorAll('.skid-error').forEach((el) => el.remove());
  }

  function renderAll() {
    removeDynamic();
    removeErrors();
    lastRendered = null;
    updateEmptyState();
    for (const msg of messages) appendMessage(msg);
    requestAnimationFrame(() => scrollToBottom(false));
  }

  function appendMessage(msg) {
    const assistant = msg.role === 'assistant';
    const ts = Number(msg.ts) || Date.now();
    const uid = assistant ? AI_UID : 'me';

    const cont = !!(lastRendered
      && lastRendered.uid === uid
      && ts - lastRendered.ts < 3 * 60 * 1000);

    const row = document.createElement('div');
    row.className = 'msg ' + (assistant ? 'bot skid-bot' : 'own') + (cont ? ' cont' : '');

    if (assistant) {
      const avatar = document.createElement('div');
      if (cont) {
        avatar.className = 'avatar ghost';
        avatar.setAttribute('aria-hidden', 'true');
      } else {
        avatar.className = 'avatar bot-avatar';
        avatar.setAttribute('aria-hidden', 'true');
        avatar.textContent = 'S';
      }
      row.appendChild(avatar);
    }

    const main = document.createElement('div');
    main.className = 'msg-main';

    if (assistant && !cont) {
      const nameEl = document.createElement('div');
      nameEl.className = 'msg-name bot-name';
      nameEl.append(document.createTextNode(AI_NAME));
      const tag = document.createElement('span');
      tag.className = 'ai-tag';
      tag.textContent = 'AI';
      nameEl.appendChild(tag);
      main.appendChild(nameEl);
    }

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    const textEl = document.createElement('span');
    textEl.className = 'msg-text';
    textEl.textContent = msg.content;
    bubble.appendChild(textEl);

    const timeEl = document.createElement('time');
    timeEl.className = 'msg-time';
    try { timeEl.dateTime = new Date(ts).toISOString(); } catch (_) { /* ignore */ }
    timeEl.textContent = formatTime(ts);
    bubble.appendChild(timeEl);

    main.appendChild(bubble);
    row.appendChild(main);
    messagesEl.appendChild(row);

    lastRendered = { uid, ts };
  }

  function appendError(text, onRetry) {
    removeErrors();
    const row = document.createElement('div');
    row.className = 'skid-error';
    row.setAttribute('role', 'alert');
    const label = document.createElement('span');
    label.textContent = text;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Retry';
    btn.addEventListener('click', () => {
      removeErrors();
      onRetry();
    });
    row.append(label, btn);
    messagesEl.appendChild(row);
    requestAnimationFrame(() => scrollToBottom(true));
  }

  /* ------------------------------------------------------------------ */
  /* Typing indicator                                                    */
  /* ------------------------------------------------------------------ */

  function renderTyping() {
    typingEl.textContent = '';
    if (!busy) return;
    typingEl.append(AI_NAME + ' is thinking');
    const dots = document.createElement('span');
    dots.className = 'tdots';
    dots.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i++) dots.appendChild(document.createElement('i'));
    typingEl.appendChild(dots);
  }

  function setBusy(value) {
    busy = value;
    renderTyping();
    updateSend();
    if (newChatBtn) newChatBtn.disabled = value;
  }

  /* ------------------------------------------------------------------ */
  /* Composer                                                            */
  /* ------------------------------------------------------------------ */

  function autoResize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }

  function updateSend() {
    sendBtn.disabled = busy || !input.value.trim();
  }

  input.addEventListener('input', () => {
    autoResize();
    updateSend();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (input.value.trim() && !busy) form.requestSubmit();
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || busy) return;
    sendMessage(text);
  });

  promptsEl.addEventListener('click', (event) => {
    const chip = event.target.closest('.prompt-chip');
    if (!chip || busy) return;
    const text = chip.dataset.prompt || chip.textContent.trim();
    if (text) sendMessage(text);
  });

  /* ------------------------------------------------------------------ */
  /* Conversation                                                        */
  /* ------------------------------------------------------------------ */

  function sendMessage(text) {
    if (busy) return;
    removeErrors();
    const userMsg = { role: 'user', content: text.slice(0, 2000), ts: Date.now() };
    messages.push(userMsg);
    messages = messages.slice(-MAX_STORED);
    saveMessages();
    updateEmptyState();
    appendMessage(userMsg);
    input.value = '';
    autoResize();
    updateSend();
    scrollToBottom(true);
    requestReply();
  }

  async function requestReply() {
    if (busy) return;
    setBusy(true);
    scrollToBottom(true);

    const context = messages.slice(-CONTEXT_TURNS).map((m) => ({
      role: m.role,
      content: m.content.slice(0, 1000),
    }));

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: context }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.error) || 'Skid could not answer right now.');
      const reply = String((data && data.reply) || '').trim();
      if (!reply) throw new Error('Skid sent an empty reply. Try again.');

      const botMsg = { role: 'assistant', content: reply.slice(0, 4000), ts: Date.now() };
      messages.push(botMsg);
      messages = messages.slice(-MAX_STORED);
      saveMessages();
      appendMessage(botMsg);
      setBusy(false);
      scrollToBottom(true);
    } catch (err) {
      setBusy(false);
      appendError((err && err.message) || 'Something went wrong.', requestReply);
    }

    if (window.matchMedia('(pointer: fine)').matches) {
      input.focus({ preventScroll: true });
    }
  }

  newChatBtn.addEventListener('click', () => {
    if (busy) {
      showToast('Hold on — Skid is still replying.');
      return;
    }
    if (messages.length === 0) {
      input.focus();
      return;
    }
    messages = [];
    saveMessages();
    renderAll();
    showToast('Started a new chat');
    input.focus({ preventScroll: true });
  });

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    toastEl.classList.remove('show');
    void toastEl.offsetWidth;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show');
      toastEl.hidden = true;
    }, 2400);
  }

  /* ------------------------------------------------------------------ */
  /* Init                                                                */
  /* ------------------------------------------------------------------ */

  messages = loadMessages();
  renderAll();
  if (window.matchMedia('(pointer: fine)').matches) {
    input.focus({ preventScroll: true });
  }
})();
