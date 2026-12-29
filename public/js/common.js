/* Shared helpers for SkidChat pages. */
(function () {
  'use strict';

  const ACCENTS = [
    '#8b5cf6', '#22d3ee', '#a3e635', '#fbbf24',
    '#fb7185', '#fb923c', '#60a5fa', '#34d399',
  ];

  const AVATAR_COLORS = [
    '#f472b6', '#60a5fa', '#34d399', '#fbbf24',
    '#a78bfa', '#fb923c', '#22d3ee', '#f87171',
  ];

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }

  function hexToRgb(hex) {
    const clean = String(hex || '').replace('#', '');
    const full = clean.length === 3
      ? clean.split('').map((c) => c + c).join('')
      : clean.padEnd(6, '0').slice(0, 6);
    const n = parseInt(full, 16);
    if (Number.isNaN(n)) return { r: 139, g: 92, b: 246 };
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  // Pick dark or light text for best contrast on a coloured background.
  function inkFor(hex) {
    const { r, g, b } = hexToRgb(hex);
    const lin = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    return lum > 0.15 ? '#090b12' : '#ffffff';
  }

  // Apply accent CSS variables to any element (root by default).
  function setAccent(el, hex) {
    const target = el || document.documentElement;
    const safe = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#8b5cf6';
    const { r, g, b } = hexToRgb(safe);
    target.style.setProperty('--accent', safe);
    target.style.setProperty('--accent-rgb', `${r}, ${g}, ${b}`);
    target.style.setProperty('--accent-ink', inkFor(safe));
  }

  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function colorForName(name) {
    return AVATAR_COLORS[hashString(String(name || '').toLowerCase()) % AVATAR_COLORS.length];
  }

  function initialsFor(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  // Pull a room code out of a pasted invite link (or a bare code).
  function extractRoomCode(raw) {
    if (!raw) return null;
    const s = String(raw).trim();
    if (!s) return null;

    const patterns = [
      /\/r\/([A-Za-z0-9]{6,24})\/?(?:[?#].*)?$/,
      /\/r\/([A-Za-z0-9]{6,24})(?:[/?#]|$)/,
      /^([A-Za-z0-9]{6,24})$/,
    ];
    for (const re of patterns) {
      const m = s.match(re);
      if (m) return m[1].toLowerCase();
    }
    return null;
  }

  function formatTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      return '';
    }
  }

  function randomId(length) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    const buf = new Uint8Array(length || 12);
    (window.crypto || window.msCrypto).getRandomValues(buf);
    for (let i = 0; i < buf.length; i++) out += chars[buf[i] % chars.length];
    return out;
  }

  window.SK = {
    ACCENTS,
    AVATAR_COLORS,
    $,
    hexToRgb,
    inkFor,
    setAccent,
    hashString,
    colorForName,
    initialsFor,
    extractRoomCode,
    formatTime,
    randomId,
  };
})();
