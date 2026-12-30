/* SkidChat — chat room logic */
(function () {
  'use strict';

  const { $, setAccent, colorForName, initialsFor, formatTime, randomId, inkFor } = window.SK;

  const UID = getUid();
  const AI_UID = 'skid-ai';
  const AI_NAME = 'Skid';

  const chatApp = $('#chatApp');
  const gateEl = $('#gate');
  const gateRoom = $('#gateRoom');
  const gateForm = $('#gateForm');
  const gateName = $('#gateName');
  const gateErr = $('#gateErr');
  const fatalEl = $('#fatal');
  const fatalTitle = $('#fatalTitle');
  const fatalText = $('#fatalText');

  const roomNameEl = $('#roomName');
  const onlinePill = $('#onlinePill');
  const onlineCountEl = $('#onlineCount');
  const copyBtn = $('#copyBtn');
  const copyBtnLabel = $('#copyBtnLabel');

  const wrap = $('#messagesWrap');
  const messagesEl = $('#messages');
  const welcomeText = $('#welcomeText');
  const typingEl = $('#typing');

  const composer = $('#composer');
  const input = $('#msgInput');
  const sendBtn = $('#sendBtn');
  const skidChip = $('#skidChip');
  const jumpBtn = $('#jumpBtn');
  const connBanner = $('#connBanner');
  const toastEl = $('#toast');

  const match = window.location.pathname.match(/^\/r\/([A-Za-z0-9]{1,40})\/?$/);
  const roomId = match ? match[1].toLowerCase() : '';

  let room = null;
  let me = { name: '' };
  let ws = null;
  let joined = false;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let lastRendered = null;
  let localTypingStop = null;
  let lastTypingSent = 0;
  let lastTypingState = false;
  let unread = 0;
  let baseTitle = 'SkidChat';
  let toastTimer = null;
  let copyTimer = null;

  /* ------------------------------------------------------------------ */
  /* Identity + storage                                                  */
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

  function cleanName(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  }

  function loadName() {
    try {
      return cleanName(localStorage.getItem('skidchat:name:' + roomId) || localStorage.getItem('skidchat:name') || '');
    } catch (_) {
      return '';
    }
  }

  function saveName(name) {
    try {
      localStorage.setItem('skidchat:name', name);
      localStorage.setItem('skidchat:name:' + roomId, name);
    } catch (_) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ */
  /* Fatal / gate states                                                 */
  /* ------------------------------------------------------------------ */

  function showFatal(title, text) {
    document.title = 'Chat not found · SkidChat';
    fatalTitle.textContent = title;
    fatalText.textContent = text;
    fatalEl.hidden = false;
    gateEl.hidden = true;
    chatApp.hidden = true;
  }

  function showGate() {
    gateEl.hidden = false;
    const saved = loadName();
    gateName.value = saved || '';
    setTimeout(() => {
      gateName.focus();
      if (saved) gateName.select();
    }, 80);
  }

  gateName.addEventListener('input', () => { gateErr.textContent = ''; });

  gateForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = cleanName(gateName.value);
    if (!name) {
      gateErr.textContent = 'Give yourself a name to join.';
      gateName.focus();
      return;
    }
    gateErr.textContent = '';
    saveName(name);
    gateEl.hidden = true;
    joinAs(name);
  });

  /* ------------------------------------------------------------------ */
  /* Room setup                                                          */
  /* ------------------------------------------------------------------ */

  async function init() {
    if (!/^[a-z0-9]{6,24}$/.test(roomId)) {
      showFatal('Link not recognised', 'This link is missing a valid room code. Ask for the invite link again, or head back home.');
      return;
    }

    try {
      const [roomRes, msgRes] = await Promise.all([
        fetch('/api/rooms/' + encodeURIComponent(roomId)),
        fetch('/api/rooms/' + encodeURIComponent(roomId) + '/messages'),
      ]);

      if (roomRes.status === 404) {
        showFatal('Chat not found', "This link doesn't lead to an existing chat. It may have been mistyped, or the room is gone.");
        return;
      }
      if (!roomRes.ok || !msgRes.ok) throw new Error('HTTP ' + roomRes.status);

      room = await roomRes.json();
      const data = await msgRes.json();
      setupRoom(Array.isArray(data.messages) ? data.messages : []);
      chatApp.hidden = false;

      const saved = loadName();
      if (saved) joinAs(saved);
      else showGate();
    } catch (_) {
      showFatal("Couldn't load this chat", 'Make sure the SkidChat server is running, then refresh this page.');
    }
  }

  function setupRoom(history) {
    setAccent(document.documentElement, room.accent);
    baseTitle = room.name + ' · SkidChat';
    document.title = baseTitle;

    roomNameEl.textContent = room.name;
    gateRoom.textContent = room.name;

    const welcome = String(room.welcome || '').trim();
    welcomeText.textContent = welcome || 'Share the link to invite people — anyone with the link can join. Mention @skid to bring Skid, the AI, into the chat.';

    for (const msg of history) appendMessage(msg);
    requestAnimationFrame(() => {
      scrollToBottom(false);
      setTimeout(() => scrollToBottom(false), 120);
    });
  }

  function joinAs(name) {
    me.name = name;
    joined = false;
    updateComposerState();
    connect(false);
  }

  /* ------------------------------------------------------------------ */
  /* WebSocket connection                                                */
  /* ------------------------------------------------------------------ */

  function connect(silent) {
    clearTimeout(reconnectTimer);
    let socket;
    try {
      socket = new WebSocket((window.location.protocol === 'https:' ? 'wss://' : 'ws://') + window.location.host + '/ws');
    } catch (_) {
      scheduleReconnect();
      return;
    }
    ws = socket;

    socket.addEventListener('open', () => {
      if (ws !== socket) return;
      try {
        socket.send(JSON.stringify({ type: 'join', roomId, name: me.name, uid: UID, silent: !!silent }));
      } catch (_) { /* close handler reconnects */ }
    });

    socket.addEventListener('message', (event) => {
      if (ws !== socket) return;
      let ev;
      try { ev = JSON.parse(event.data); } catch (_) { return; }
      if (ev && typeof ev === 'object') handleEvent(ev);
    });

    socket.addEventListener('close', () => {
      if (ws !== socket) return;
      ws = null;
      joined = false;
      lastTypingState = false;
      clearTimeout(localTypingStop);
      typingEl.textContent = '';
      updateComposerState();
      setOnline(0);
      setConnBanner(true);
      scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      try { socket.close(); } catch (_) { /* ignore */ }
    });
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    const delay = Math.min(8000, 900 * Math.pow(1.6, reconnectAttempts));
    reconnectAttempts = Math.min(reconnectAttempts + 1, 6);
    reconnectTimer = setTimeout(() => connect(true), delay + Math.random() * 250);
  }

  function handleEvent(ev) {
    switch (ev.type) {
      case 'joined':
        joined = true;
        reconnectAttempts = 0;
        setConnBanner(false);
        setOnline(Number(ev.online) || 1);
        updateComposerState();
        if (window.matchMedia('(pointer: fine)').matches) {
          input.focus({ preventScroll: true });
        }
        break;

      case 'presence':
        setOnline(Number(ev.online) || 0);
        break;

      case 'system':
        appendSystem(ev.text);
        trimDom();
        if (isNearBottom(200)) scrollToBottom(true);
        break;

      case 'message':
        if (ev.message) onIncoming(ev.message);
        break;

      case 'typing':
        renderTyping(Array.isArray(ev.typers) ? ev.typers : []);
        break;

      case 'error':
        showToast(ev.message || 'Something went wrong.');
        break;

      default:
        break;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Messages rendering                                                  */
  /* ------------------------------------------------------------------ */

  function isOwn(msg) {
    return !!(msg && msg.from && msg.from.uid && msg.from.uid === UID);
  }

  function isBot(msg) {
    return !!(msg && msg.from && msg.from.uid === AI_UID);
  }

  function appendMessage(msg) {
    const own = isOwn(msg);
    const bot = isBot(msg);
    const name = bot ? AI_NAME : ((msg.from && msg.from.name) || 'Guest');
    const uid = (msg.from && msg.from.uid) || '';
    const ts = Number(msg.ts) || Date.now();

    const cont = !!(lastRendered
      && lastRendered.type === 'msg'
      && lastRendered.uid === uid
      && lastRendered.name === name
      && ts - lastRendered.ts < 3 * 60 * 1000);

    const row = document.createElement('div');
    row.className = 'msg' + (own ? ' own' : '') + (cont ? ' cont' : '') + (bot ? ' bot' : '');
    if (msg.id) row.dataset.id = msg.id;

    if (!own) {
      const avatar = document.createElement('div');
      if (cont) {
        avatar.className = 'avatar ghost';
        avatar.setAttribute('aria-hidden', 'true');
      } else if (bot) {
        avatar.className = 'avatar bot-avatar';
        avatar.setAttribute('aria-hidden', 'true');
        avatar.textContent = 'S';
      } else {
        const color = colorForName(name);
        avatar.className = 'avatar';
        avatar.style.background = color;
        avatar.style.color = inkFor(color);
        avatar.textContent = initialsFor(name);
      }
      row.appendChild(avatar);
    }

    const main = document.createElement('div');
    main.className = 'msg-main';

    if (!own && !cont) {
      const nameEl = document.createElement('div');
      nameEl.className = 'msg-name';
      if (bot) {
        nameEl.classList.add('bot-name');
        nameEl.append(document.createTextNode(AI_NAME));
        const tag = document.createElement('span');
        tag.className = 'ai-tag';
        tag.textContent = 'AI';
        nameEl.appendChild(tag);
      } else {
        nameEl.style.color = colorForName(name);
        nameEl.textContent = name;
      }
      main.appendChild(nameEl);
    }

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    const textEl = document.createElement('span');
    textEl.className = 'msg-text';
    textEl.textContent = msg.text;
    bubble.appendChild(textEl);

    const timeEl = document.createElement('time');
    timeEl.className = 'msg-time';
    try { timeEl.dateTime = new Date(ts).toISOString(); } catch (_) { /* ignore */ }
    timeEl.textContent = formatTime(ts);
    bubble.appendChild(timeEl);

    main.appendChild(bubble);
    row.appendChild(main);
    messagesEl.appendChild(row);

    lastRendered = { type: 'msg', uid, name, ts };
  }

  function appendSystem(text) {
    const el = document.createElement('div');
    el.className = 'sys';
    el.textContent = text;
    messagesEl.appendChild(el);
    lastRendered = { type: 'sys' };
  }

  function trimDom() {
    while (messagesEl.children.length > 1200) {
      const first = messagesEl.children[1]; // keep welcome card at index 0
      if (!first) break;
      first.remove();
    }
  }

  function onIncoming(msg) {
    const near = isNearBottom();
    const own = isOwn(msg);
    appendMessage(msg);
    trimDom();

    if (own || near) {
      scrollToBottom(true);
    } else {
      jumpBtn.hidden = false;
      if (document.hidden && !own) bumpUnread();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Typing indicator                                                    */
  /* ------------------------------------------------------------------ */

  function renderTyping(typers) {
    typingEl.textContent = '';
    const others = [];
    for (const t of typers) {
      if (!t || !t.name) continue;
      const isMe = t.uid ? t.uid === UID : t.name === me.name;
      if (!isMe && !others.includes(t.name)) others.push(t.name);
    }
    if (others.length === 0) return;

    let label;
    if (others.length === 1) label = others[0] + ' is typing';
    else if (others.length === 2) label = others[0] + ' and ' + others[1] + ' are typing';
    else label = others[0] + ', ' + others[1] + ' and ' + (others.length - 2) + ' more are typing';

    typingEl.append(label);
    const dots = document.createElement('span');
    dots.className = 'tdots';
    dots.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i++) dots.appendChild(document.createElement('i'));
    typingEl.appendChild(dots);
  }

  function sendTyping(isTyping) {
    if (!joined || !ws || ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify({ type: 'typing', isTyping: !!isTyping })); } catch (_) { /* ignore */ }
  }

  function signalTyping() {
    const hasText = input.value.trim().length > 0;
    clearTimeout(localTypingStop);

    if (!hasText) {
      if (lastTypingState) {
        lastTypingState = false;
        sendTyping(false);
      }
      return;
    }

    const now = Date.now();
    if (!lastTypingState || now - lastTypingSent > 1500) {
      lastTypingState = true;
      lastTypingSent = now;
      sendTyping(true);
    }
    localTypingStop = setTimeout(() => {
      lastTypingState = false;
      sendTyping(false);
    }, 2200);
  }

  /* ------------------------------------------------------------------ */
  /* Composer                                                            */
  /* ------------------------------------------------------------------ */

  function autoResize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }

  function updateComposerState() {
    input.disabled = !joined;
    sendBtn.disabled = !joined || !input.value.trim();
    if (skidChip) skidChip.disabled = !joined;
  }

  // "Ask Skid" chip: drops "@skid " into the message box at the cursor.
  function insertSkidMention() {
    if (!joined) return;
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : input.value.length;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    const insert = lead + '@skid ';
    input.value = before + insert + after.replace(/^\s+/, '');
    const pos = (before + insert).length;
    try { input.setSelectionRange(pos, pos); } catch (_) { /* ignore */ }
    input.focus();
    autoResize();
    sendBtn.disabled = !joined || !input.value.trim();
    signalTyping();
  }

  if (skidChip) skidChip.addEventListener('click', insertSkidMention);

  input.addEventListener('input', () => {
    autoResize();
    sendBtn.disabled = !joined || !input.value.trim();
    signalTyping();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (input.value.trim()) composer.requestSubmit();
    }
  });

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || !joined || !ws || ws.readyState !== WebSocket.OPEN) return;

    try { ws.send(JSON.stringify({ type: 'message', text })); } catch (_) { return; }

    input.value = '';
    autoResize();
    sendBtn.disabled = true;
    clearTimeout(localTypingStop);
    if (lastTypingState) {
      lastTypingState = false;
      sendTyping(false);
    }
    input.focus();
  });

  /* ------------------------------------------------------------------ */
  /* Scrolling + unread                                                  */
  /* ------------------------------------------------------------------ */

  function isNearBottom(threshold) {
    const limit = typeof threshold === 'number' ? threshold : 110;
    return wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < limit;
  }

  function scrollToBottom(smooth) {
    wrap.scrollTo({ top: wrap.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    jumpBtn.hidden = true;
    clearUnread();
  }

  wrap.addEventListener('scroll', () => {
    if (isNearBottom(40)) jumpBtn.hidden = true;
  });

  jumpBtn.addEventListener('click', () => {
    scrollToBottom(true);
  });

  function bumpUnread() {
    unread += 1;
    document.title = '(' + unread + ') ' + baseTitle;
  }

  function clearUnread() {
    if (unread > 0) {
      unread = 0;
      document.title = baseTitle;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) clearUnread();
  });
  window.addEventListener('focus', clearUnread);

  /* ------------------------------------------------------------------ */
  /* Presence, copy link, toast                                          */
  /* ------------------------------------------------------------------ */

  function setOnline(count) {
    onlineCountEl.textContent = String(count);
    onlinePill.classList.toggle('empty', count === 0);
  }

  function setConnBanner(show) {
    connBanner.hidden = !show;
  }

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

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  copyBtn.addEventListener('click', async () => {
    const url = window.location.origin + '/r/' + roomId;
    let ok = false;
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch (_) {
      ok = fallbackCopy(url);
    }

    if (ok) {
      copyBtn.classList.add('copied');
      copyBtnLabel.textContent = 'Copied!';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.classList.remove('copied');
        copyBtnLabel.textContent = 'Copy link';
      }, 1800);
      showToast('Invite link copied');
    } else {
      showToast("Couldn't copy — copy the URL from the address bar instead.");
    }
  });

  init();
})();
