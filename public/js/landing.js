/* SkidChat — landing page logic */
(function () {
  'use strict';

  const { ACCENTS, $, setAccent, extractRoomCode } = window.SK;

  const btnChat = $('#btnChat');
  const btnCreate = $('#btnCreate');
  const joinPanel = $('#joinPanel');
  const createPanel = $('#createPanel');

  const joinForm = $('#joinForm');
  const joinInput = $('#joinInput');
  const joinHint = $('#joinHint');
  const joinSubmit = $('#joinSubmit');
  const joinHintHTML = joinHint.innerHTML;
  const joinBtnHTML = joinSubmit.innerHTML;

  const createForm = $('#createForm');
  const createError = $('#createError');
  const createSubmit = $('#createSubmit');
  const createBtnHTML = createSubmit.innerHTML;
  const roomNameInput = $('#roomNameInput');
  const welcomeInput = $('#welcomeInput');
  const yourNameInput = $('#yourNameInput');
  const swatches = $('#swatches');
  const preview = $('#preview');
  const pvName = $('#pvName');
  const pvWelcome = $('#pvWelcome');

  const createdBox = $('#createdBox');
  const createdLink = $('#createdLink');
  const copyLinkBtn = $('#copyLinkBtn');
  const copyStatus = $('#copyStatus');
  const openChatLink = $('#openChatLink');
  const shareLinkBtn = $('#shareLinkBtn');
  const createAnotherBtn = $('#createAnotherBtn');

  let selectedAccent = ACCENTS[0];
  let createdRoom = null;
  let copyTimer = null;

  /* ---------------- storage helpers ---------------- */

  function loadName() {
    try { return localStorage.getItem('skidchat:name') || ''; } catch (_) { return ''; }
  }
  function saveName(name) {
    try { localStorage.setItem('skidchat:name', name); } catch (_) { /* ignore */ }
  }

  /* ---------------- panels ---------------- */

  function animateIn(panel) {
    panel.hidden = false;
    panel.classList.remove('panel-in');
    void panel.offsetWidth; // restart animation
    panel.classList.add('panel-in');
  }

  function closePanel(panel, button) {
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    button.classList.remove('active');
  }

  function openPanel(panel, button) {
    animateIn(panel);
    button.setAttribute('aria-expanded', 'true');
    button.classList.add('active');
  }

  btnChat.addEventListener('click', () => {
    const willOpen = joinPanel.hidden;
    closePanel(createPanel, btnCreate);
    if (!willOpen) {
      closePanel(joinPanel, btnChat);
      return;
    }
    resetJoinHint();
    openPanel(joinPanel, btnChat);
    requestAnimationFrame(() => {
      joinInput.focus({ preventScroll: true });
      joinPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  btnCreate.addEventListener('click', () => {
    const willOpen = createPanel.hidden;
    closePanel(joinPanel, btnChat);
    if (!willOpen) {
      closePanel(createPanel, btnCreate);
      return;
    }
    openPanel(createPanel, btnCreate);
    requestAnimationFrame(() => {
      createPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (createForm.hidden) {
        createAnotherBtn.focus({ preventScroll: true });
      } else {
        roomNameInput.focus({ preventScroll: true });
      }
    });
  });

  /* ---------------- join flow ---------------- */

  function resetJoinHint() {
    joinHint.innerHTML = joinHintHTML;
    joinHint.classList.remove('error');
    joinInput.classList.remove('invalid');
  }

  function showJoinError(message) {
    joinHint.textContent = message;
    joinHint.classList.add('error');
    joinInput.classList.add('invalid');
  }

  function setJoinBusy(busy) {
    joinSubmit.disabled = busy;
    joinSubmit.innerHTML = busy ? 'Joining…' : joinBtnHTML;
  }

  joinInput.addEventListener('input', () => {
    if (joinHint.classList.contains('error')) resetJoinHint();
  });

  joinForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const code = extractRoomCode(joinInput.value);
    if (!code) {
      showJoinError("Hmm, that doesn't look like a SkidChat link. Paste the full link or the 12-character code.");
      joinInput.focus();
      return;
    }

    setJoinBusy(true);
    try {
      const res = await fetch('/api/rooms/' + encodeURIComponent(code));
      if (res.ok) {
        const room = await res.json();
        window.location.href = '/r/' + encodeURIComponent(room.id);
        return;
      }
      if (res.status === 404) {
        showJoinError("No chat found at that link. Double-check it for typos.");
      } else {
        showJoinError('The server had a hiccup. Try again in a moment.');
      }
    } catch (_) {
      showJoinError("Couldn't reach the server. Check your connection and try again.");
    }
    setJoinBusy(false);
    joinInput.focus();
    joinInput.select();
  });

  /* ---------------- create flow: swatches ---------------- */

  ACCENTS.forEach((color) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch';
    btn.style.background = color;
    btn.style.color = color;
    btn.dataset.color = color;
    btn.setAttribute('aria-label', 'Accent colour ' + color);
    btn.setAttribute('aria-pressed', String(color === selectedAccent));
    if (color === selectedAccent) btn.classList.add('selected');
    btn.addEventListener('click', () => {
      selectedAccent = color;
      swatches.querySelectorAll('.swatch').forEach((s) => {
        const on = s === btn;
        s.classList.toggle('selected', on);
        s.setAttribute('aria-pressed', String(on));
      });
      updatePreview();
    });
    swatches.appendChild(btn);
  });

  /* ---------------- create flow: live preview ---------------- */

  function updatePreview() {
    setAccent(preview, selectedAccent);
    pvName.textContent = roomNameInput.value.trim() || 'Your chat';
    pvWelcome.textContent = welcomeInput.value.trim() || 'Share the link to invite people.';
  }

  roomNameInput.addEventListener('input', updatePreview);
  welcomeInput.addEventListener('input', updatePreview);

  const savedName = loadName();
  if (savedName) yourNameInput.value = savedName;

  /* ---------------- create flow: submit ---------------- */

  function setCreateBusy(busy) {
    createSubmit.disabled = busy;
    createSubmit.innerHTML = busy ? 'Creating…' : createBtnHTML;
  }

  createForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    createError.textContent = '';

    const name = roomNameInput.value.trim() || 'Untitled chat';
    const welcome = welcomeInput.value.trim();
    const yourName = yourNameInput.value.replace(/\s+/g, ' ').trim().slice(0, 24);

    setCreateBusy(true);
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, accent: selectedAccent, welcome }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error((data && data.error) || 'Could not create the chat. Try again.');
      }
      if (yourName) saveName(yourName);
      showCreated(data);
    } catch (err) {
      createError.textContent = (err && err.message) || 'Could not create the chat. Try again.';
    } finally {
      setCreateBusy(false);
    }
  });

  function showCreated(room) {
    createdRoom = room;
    const url = window.location.origin + '/r/' + room.id;
    createdLink.value = url;
    openChatLink.href = '/r/' + encodeURIComponent(room.id);
    copyStatus.textContent = '';
    resetCopyButton();

    createForm.hidden = true;
    createdBox.hidden = false;
    createdBox.classList.remove('panel-in');
    void createdBox.offsetWidth;
    createdBox.classList.add('panel-in');

    let canShare = false;
    try { canShare = typeof navigator.share === 'function'; } catch (_) { canShare = false; }
    shareLinkBtn.hidden = !canShare;

    requestAnimationFrame(() => {
      createdBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
      openChatLink.focus({ preventScroll: true });
    });
  }

  /* ---------------- created box: copy / share / reset ---------------- */

  function resetCopyButton() {
    clearTimeout(copyTimer);
    copyLinkBtn.textContent = 'Copy';
    copyLinkBtn.classList.remove('copied');
  }

  async function copyLink() {
    const text = createdLink.value;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (_) {
      try {
        createdLink.focus();
        createdLink.select();
        createdLink.setSelectionRange(0, text.length);
        ok = document.execCommand('copy');
      } catch (_) { ok = false; }
    }

    resetCopyButton();
    if (ok) {
      copyLinkBtn.textContent = 'Copied!';
      copyLinkBtn.classList.add('copied');
      copyStatus.textContent = 'Invite link copied to clipboard.';
      copyTimer = setTimeout(resetCopyButton, 1800);
    } else {
      copyStatus.textContent = "Couldn't copy automatically — select the link and copy it manually.";
      createdLink.focus();
      createdLink.select();
    }
  }

  copyLinkBtn.addEventListener('click', copyLink);

  shareLinkBtn.addEventListener('click', async () => {
    if (!createdRoom) return;
    const url = createdLink.value;
    try {
      await navigator.share({
        title: 'Join ' + createdRoom.name + ' on SkidChat',
        text: 'Join my SkidChat room "' + createdRoom.name + '" — anyone with the link can join.',
        url,
      });
    } catch (err) {
      if (err && err.name !== 'AbortError') copyLink();
    }
  });

  createAnotherBtn.addEventListener('click', () => {
    createdBox.hidden = true;
    createForm.hidden = false;
    roomNameInput.value = '';
    welcomeInput.value = '';
    createError.textContent = '';
    selectedAccent = ACCENTS[0];
    swatches.querySelectorAll('.swatch').forEach((s) => {
      const on = s.dataset.color === selectedAccent;
      s.classList.toggle('selected', on);
      s.setAttribute('aria-pressed', String(on));
    });
    updatePreview();
    requestAnimationFrame(() => {
      createPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      roomNameInput.focus({ preventScroll: true });
    });
  });

  /* ---------------- init ---------------- */

  updatePreview();

  // Focus the join box straight away if the URL already points at a room link.
  const params = new URLSearchParams(window.location.search);
  const prefill = params.get('link') || params.get('code');
  if (prefill) {
    joinInput.value = prefill;
  }
})();
