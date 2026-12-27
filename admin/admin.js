/* ═══════════════════════════════════════════════════════════════
   Omni.sitee — Admin Dashboard (Owner & Staff Studio)
   Owners and staff CAN sign out (opposite of the customer app).

   Sign-in flow:
     1. The login form posts the email + password to /api/admin-login.
     2. That Vercel Function checks them against OWNER_* / STAFF_N_* env
        vars, syncs the person to Supabase Auth + staff_users and returns
        a real Supabase session.
     3. This page installs the session, claims the staff profile with
        admin_claim_account and opens the dashboard.
   =═══════════════════════════════════════════════════════════════ */

import { createClient } from '../vendor/supabase.js';

const QR_SCRIPT_URL = new URL('../vendor/qrcode.min.js', import.meta.url).href;
const OWNER_VIEWS = new Set(['staff', 'audit']);

let supabase = null;
let motionQuery = null;
let qrScriptPromise = null;

const state = {
  session: null,
  staff: null,
  business: null,
  view: 'overview',
  authenticated: false,
  authInProgress: false,
  skipNextVerify: false,
  customerUrl: '',
  data: { pending: [], customers: [], history: [], rewards: [], audit: [], staffList: [] },
};

// ───────────────────────────── Tiny DOM helpers ─────────────────────────────

function $(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function prefersReducedMotion() {
  return !!(motionQuery && motionQuery.matches);
}

function dismissLoader() {
  document.documentElement.dataset.ready = '1';
  const loader = $('app-loader');
  if (!loader || loader.classList.contains('app-loader--done')) return;
  if (prefersReducedMotion()) {
    loader.classList.add('app-loader--done');
    return;
  }
  requestAnimationFrame(() => loader.classList.add('app-loader--done'));
}

/** Build a CSS url() token that a quote/backslash/newline cannot break out of. */
function bgUrl(url) {
  const raw = String(url ?? '');
  if (raw.length > 2048) return 'none';
  const safe = raw.replace(/[\\"\r\n\u2028\u2029]/g, ch => `\\${ch}`);
  return `url("${safe}")`;
}

function setLogo(el, url) {
  if (!el) return;
  const raw = String(url ?? '').trim();
  if (raw) {
    el.style.backgroundImage = bgUrl(raw);
    el.classList.add('brand-mark--img');
  } else {
    el.style.removeProperty('background-image');
    el.classList.remove('brand-mark--img');
  }
}

function setBtnLabel(btn, text) {
  if (!btn) return;
  const label = btn.querySelector('.btn-label');
  if (label) label.textContent = text;
  else btn.textContent = text;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    + ' · ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

// ───────────────────────────── Toast ─────────────────────────────

let toastTimer = null;

function toast(message) {
  const el = $('toast');
  if (!el) return;
  const text = $('toast-text');
  if (text) text.textContent = message;
  else el.textContent = message;
  el.hidden = false;
  // Restart the entrance animation on rapid consecutive toasts.
  el.style.animation = 'none';
  void el.offsetWidth;
  el.style.animation = '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

// ───────────────────────────── Modal dialog ─────────────────────────────

let dialogResolve = null;

function initDialog() {
  const dialog = $('action-dialog');
  if (!dialog) return;

  const form = $('dialog-form');
  if (form) {
    form.addEventListener('submit', e => {
      e.preventDefault();
      const requireReason = dialog.dataset.requireReason === '1';
      if (requireReason) {
        const input = $('dialog-reason');
        const reason = String(input?.value || '').trim();
        if (!reason) {
          const err = $('dialog-reason-error');
          if (err) err.hidden = false;
          if (input) input.focus();
          return;
        }
        closeDialog(reason);
      } else {
        closeDialog(true);
      }
    });
  }

  const cancel = $('dialog-cancel');
  if (cancel) cancel.addEventListener('click', () => closeDialog(null));

  // Escape key: keep the dialog's native cancel from closing it without
  // resolving the pending promise.
  dialog.addEventListener('cancel', e => {
    e.preventDefault();
    closeDialog(null);
  });

  // Click on the backdrop (the dialog element itself) closes it.
  dialog.addEventListener('click', e => {
    if (e.target === dialog) closeDialog(null);
  });

  const reason = $('dialog-reason');
  if (reason) {
    reason.addEventListener('input', () => {
      const err = $('dialog-reason-error');
      if (err) err.hidden = true;
    });
  }
}

function closeDialog(value) {
  const dialog = $('action-dialog');
  if (dialog && dialog.open) dialog.close();
  const resolve = dialogResolve;
  dialogResolve = null;
  if (resolve) resolve(value);
}

/**
 * Accessible confirm / reason dialog built on <dialog>.
 * Resolves `true` when confirmed, `null` when cancelled — or, when
 * `requireReason` is set, the trimmed reason string (or `null`).
 */
function openDialog(opts = {}) {
  const dialog = $('action-dialog');
  if (!dialog || typeof dialog.showModal !== 'function') {
    // Ancient browser fallback.
    if (opts.requireReason) {
      const raw = window.prompt(opts.reasonPrompt || `${opts.title || 'Confirm'} — reason (required):`);
      const trimmed = String(raw || '').trim();
      return Promise.resolve(trimmed || null);
    }
    return Promise.resolve(window.confirm(opts.message || opts.title || 'Are you sure?') ? true : null);
  }

  if (dialog.open) closeDialog(null);

  const icon = $('dialog-icon');
  const title = $('dialog-title');
  const message = $('dialog-message');
  const confirmBtn = $('dialog-confirm');
  const reasonField = $('dialog-reason-field');
  const reasonLabel = dialog.querySelector('label[for="dialog-reason"]');
  const reasonInput = $('dialog-reason');
  const reasonError = $('dialog-reason-error');

  if (icon) icon.textContent = opts.icon || '?';
  if (title) title.textContent = opts.title || 'Confirm';
  if (message) message.textContent = opts.message || '';
  if (confirmBtn) {
    confirmBtn.textContent = opts.confirmLabel || 'Confirm';
    confirmBtn.className = opts.tone === 'danger' ? 'btn btn--danger' : 'btn btn--primary';
  }
  dialog.dataset.tone = opts.tone || 'default';
  dialog.dataset.requireReason = opts.requireReason ? '1' : '';
  if (reasonField) reasonField.hidden = !opts.requireReason;
  if (reasonLabel && opts.reasonLabel) reasonLabel.textContent = opts.reasonLabel;
  if (reasonInput) {
    reasonInput.value = '';
    if (opts.reasonPlaceholder) reasonInput.placeholder = opts.reasonPlaceholder;
  }
  if (reasonError) reasonError.hidden = true;
  dialog.dataset.requiringReason = opts.requireReason ? 'yes' : '';

  return new Promise(resolve => {
    dialogResolve = resolve;
    dialog.showModal();
    if (opts.requireReason && reasonInput) {
      setTimeout(() => { if (dialog.open && document.activeElement !== reasonInput) reasonInput.focus(); }, 30);
    }
  });
}

// ───────────────────────────── 3D tilt (preview card & login art) ─────────────────────────────

function initTilt() {
  const fine = window.matchMedia
    ? window.matchMedia('(hover: hover) and (pointer: fine)').matches
    : false;
  if (!fine) return;

  const bind = (scene, target, opts) => {
    let frame = 0;
    let latest = null;

    const reset = () => {
      latest = null;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      target.style.removeProperty('--rx');
      target.style.removeProperty('--ry');
      if (opts.sheen) {
        target.style.removeProperty('--mx');
        target.style.removeProperty('--my');
      }
    };

    const apply = () => {
      frame = 0;
      if (!latest) return;
      if (prefersReducedMotion()) {
        reset();
        return;
      }
      const rect = scene.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const nx = Math.max(-1, Math.min(1, ((latest.clientX - rect.left) / rect.width) * 2 - 1));
      const ny = Math.max(-1, Math.min(1, ((latest.clientY - rect.top) / rect.height) * 2 - 1));
      target.style.setProperty('--rx', `${(opts.baseRx - ny * opts.rx).toFixed(2)}deg`);
      target.style.setProperty('--ry', `${(opts.baseRy + nx * opts.ry).toFixed(2)}deg`);
      if (opts.sheen) {
        target.style.setProperty('--mx', `${((nx + 1) * 50).toFixed(1)}%`);
        target.style.setProperty('--my', `${((ny + 1) * 50).toFixed(1)}%`);
      }
    };

    scene.addEventListener('pointermove', e => {
      if (e.pointerType === 'touch' || prefersReducedMotion()) return;
      latest = e;
      if (!frame) frame = requestAnimationFrame(apply);
    });
    scene.addEventListener('pointerleave', reset);
    scene.addEventListener('pointercancel', reset);
  };

  const artTarget = document.querySelector('.art-card[data-tilt]');
  const artScene = artTarget ? artTarget.closest('.art-stage') : null;
  if (artTarget && artScene) {
    bind(artScene, artTarget, { rx: 6, ry: 10, baseRx: 4, baseRy: -12, sheen: false });
  }

  const preview = $('preview-card');
  const previewScene = preview ? preview.closest('.pc-scene') : null;
  if (preview && previewScene) {
    bind(previewScene, preview, { rx: 5, ry: 7, baseRx: 4, baseRy: -7, sheen: true });
  }
}

// ───────────────────────────── Config ─────────────────────────────

async function loadEnv() {
  // config.json is the primary source: static hosts (Live Server, GitHub Pages…)
  // commonly return 404 for dotfiles such as /.env. On Vercel the build writes
  // dist/config.json from project env vars and /api/config is a final fallback.
  // .env is still read last for hosts that serve it.
  const candidates = ['../config.json', '/config.json', '/api/config', '../.env', './.env', '/.env'];
  for (const path of candidates) {
    try {
      // A hanging server on one candidate must not leave boot() pending forever.
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      let res;
      try {
        res = await fetch(path, { cache: 'no-store', signal: ac.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) continue;
      const text = (await res.text()).replace(/^\uFEFF/, '');
      if (!text) continue;

      // config.json / /api/config return JSON with the two public keys.
      if (text.trimStart().startsWith('{')) {
        try {
          const json = JSON.parse(text);
          const url = String(json?.VITE_SUPABASE_URL || '').trim();
          const key = String(json?.VITE_SUPABASE_ANON_KEY || '').trim();
          if (url && key) return { VITE_SUPABASE_URL: url, VITE_SUPABASE_ANON_KEY: key };
        } catch { /* not JSON — keep looking */ }
        continue;
      }

      // A 200 with an HTML error page is not an env file.
      if (/^\s*</.test(text)) continue;

      const env = {};
      text.split(/\r?\n/).forEach(line => {
        let t = line.trim();
        if (!t || t.startsWith('#')) return;
        if (t.startsWith('export ')) t = t.slice(7).trim();

        const i = t.indexOf('=');
        if (i < 0) return;

        const key = t.slice(0, i).trim();
        let value = t.slice(i + 1).trim();

        // Unquoted value may carry an inline comment: KEY=value # note
        if (!/^["']/.test(value)) {
          const hash = value.indexOf(' #');
          if (hash >= 0) value = value.slice(0, hash).trim();
        }
        const quote = value[0];
        if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
          value = value.slice(1, -1);
        }
        env[key] = value;
      });

      if (env.VITE_SUPABASE_URL && env.VITE_SUPABASE_ANON_KEY) return env;
    } catch { /* try next */ }
  }
  throw new Error('Environment configuration not found (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY). Run "npm run config" to regenerate config.json, or deploy on Vercel.');
}

async function boot() {
  const env = await loadEnv();
  supabase = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY);
  init();
}

function bootFailed(err) {
  console.error('Boot failed:', err);
  showLogin();
  setLoginError('Service unavailable — check your configuration and refresh the page.');
  const btn = $('login-submit');
  if (btn) btn.disabled = true;
}

// ───────────────────────────── Auth UI ─────────────────────────────

function setLoginError(message) {
  const errEl = $('login-error');
  if (!errEl) return;
  if (!message) {
    errEl.hidden = true;
    errEl.textContent = '';
    return;
  }
  // Unhide first, then populate on the next frame so screen readers announce it.
  errEl.hidden = false;
  errEl.textContent = message;
  requestAnimationFrame(() => {
    if (!errEl.hidden) errEl.textContent = message;
  });
}

function setLoginBusy(busy, label) {
  const btn = $('login-submit');
  if (!btn) return;
  btn.disabled = !!busy;
  if (busy) btn.setAttribute('aria-busy', 'true');
  else btn.removeAttribute('aria-busy');
  setBtnLabel(btn, label || 'Sign in to dashboard');
}

function setPasswordVisible(visible) {
  const input = $('login-password');
  const toggle = $('toggle-password');
  if (!input || !toggle) return;
  input.type = visible ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
  toggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
  toggle.title = visible ? 'Hide password' : 'Show password';
}

function resetDashboardUi() {
  ['stat-customers', 'stat-stamps-today', 'stat-rewards', 'stat-pending'].forEach(id => setText(id, '—'));
  updatePendingBadge(0);
  const list = $('pending-list');
  if (list) list.textContent = '';
  ['customers-body', 'history-body', 'rewards-body', 'staff-body', 'audit-body'].forEach(id => {
    const tbody = $(id);
    if (tbody) tbody.textContent = '';
  });
  const urlEl = $('admin-site-url');
  if (urlEl) urlEl.textContent = '—';
  const qrBox = $('admin-site-qr');
  if (qrBox) {
    qrBox.textContent = '';
    delete qrBox.dataset.url;
  }
  const preview = $('preview-stamps');
  if (preview) preview.textContent = '';
}

function showLogin() {
  const loginScreen = $('login-screen');
  const dash = $('dashboard-screen');
  const wasInDashboard = !!(dash && !dash.hidden);

  state.session = null;
  state.staff = null;
  state.business = null;
  state.view = 'overview';
  state.authenticated = false;
  state.authInProgress = false;
  state.skipNextVerify = false;
  state.customerUrl = '';
  state.data = { pending: [], customers: [], history: [], rewards: [], audit: [], staffList: [] };

  pendingInitialised = false;
  seenPendingIds = new Set();

  document.body.classList.remove('is-authed');
  document.title = 'Omni.sitee — Admin';
  if (loginScreen) loginScreen.hidden = false;
  if (dash) dash.hidden = true;

  // Clear the password on logout — shared-device hygiene.
  const pw = $('login-password');
  if (pw) pw.value = '';
  const toggle = $('toggle-password');
  if (toggle && toggle.getAttribute('aria-pressed') === 'true') setPasswordVisible(false);

  setLoginError(null);
  setLoginBusy(false, 'Sign in to dashboard');
  resetDashboardUi();
  dismissLoader();

  if (wasInDashboard) {
    const email = $('login-email');
    if (email) {
      requestAnimationFrame(() => {
        try { email.focus({ preventScroll: true }); } catch { email.focus(); }
      });
    }
  }
}

// ───────────────────────────── Session verification ─────────────────────────────

/**
 * Ask the server whether the person behind this Supabase session is still on
 * the OWNER_* / STAFF_N_* allow-list. Only an explicit 401/403 denies access;
 * if the function is unreachable (static preview, 404/5xx) we fall through to
 * the database-backed admin_claim_account check below.
 */
async function verifySessionAllowed(session) {
  try {
    const res = await fetch('/api/admin-session', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: '{}',
      cache: 'no-store',
    });
    if (res.ok) return { ok: true };
    if (res.status === 401 || res.status === 403) {
      let payload = null;
      try { payload = await res.json(); } catch { /* ignore */ }
      return {
        ok: false,
        message: payload?.error === 'ACCESS_REVOKED'
          ? (payload.message || 'Your access has been removed. Ask the owner to add you again.')
          : 'Your session has expired. Please sign in again.',
      };
    }
    return { ok: true, unverified: true };
  } catch {
    return { ok: true, unverified: true };
  }
}

async function handleIncomingSession(session) {
  if (!session || state.authenticated || state.authInProgress) return;

  // A session created by our own login form was just verified by /api/admin-login.
  if (state.skipNextVerify) {
    state.skipNextVerify = false;
    return onAuthenticated(session);
  }

  // auth-js can announce a restored session on more than one event; hold the
  // guard while the verification round-trip is in flight so it runs only once.
  state.authInProgress = true;
  let check;
  try {
    check = await verifySessionAllowed(session);
  } finally {
    state.authInProgress = false;
  }
  if (!check.ok) {
    await supabase.auth.signOut().catch(() => {});
    showLogin();
    setLoginError(check.message || 'Your session is no longer valid. Please sign in again.');
    return;
  }
  return onAuthenticated(session);
}

async function onAuthenticated(session) {
  if (state.authenticated || state.authInProgress) return;
  state.authInProgress = true;
  state.session = session;

  try {
    // 1. Link the auth user → staff record
    const { data: staff, error: staffErr } = await supabase.rpc('admin_claim_account');
    if (staffErr) throw staffErr;
    if (!staff) throw new Error('NO_STAFF_ACCOUNT');
    state.staff = staff;

    // 2. Load the business
    const { data: biz, error: bizErr } = await supabase
      .from('businesses')
      .select('*')
      .eq('id', staff.business_id)
      .single();
    if (bizErr) throw bizErr;
    state.business = biz;

    // 3. Show the dashboard
    state.authenticated = true;
    const loginScreen = $('login-screen');
    const dash = $('dashboard-screen');
    if (loginScreen) loginScreen.hidden = true;
    if (dash) dash.hidden = false;
    document.body.classList.add('is-authed');
    dismissLoader();

    renderShell();
    await loadView('overview');

    // Move focus to the page heading for keyboard / screen-reader users.
    const heading = $('overview-title');
    if (heading) {
      heading.setAttribute('tabindex', '-1');
      try { heading.focus({ preventScroll: true }); } catch { heading.focus(); }
    }
  } catch (err) {
    console.error('Auth failed:', err);
    await supabase.auth.signOut().catch(() => {});
    showLogin();
    const code = String(err?.message || '');
    if (code === 'NO_STAFF_ACCOUNT') {
      setLoginError('This account is not linked to a business. Ask your owner to add you.');
    } else if (/failed to fetch|network|load failed/i.test(code)) {
      setLoginError('Could not reach the server. Check your connection and try again.');
    } else {
      setLoginError('Could not sign in. Please contact your administrator.');
    }
  } finally {
    state.authInProgress = false;
  }
}

function init() {
  supabase.auth.onAuthStateChange((event, session) => {
    // Never do async work directly inside this callback — supabase-js v2
    // can deadlock during SIGNED_IN if you call other auth-dependent APIs.
    if (event === 'INITIAL_SESSION') {
      if (session) setTimeout(() => handleIncomingSession(session), 0);
      else showLogin();
    } else if (event === 'SIGNED_IN' && session) {
      setTimeout(() => handleIncomingSession(session), 0);
    } else if (event === 'SIGNED_OUT') {
      if (!state.authInProgress) showLogin();
    }
  });
}

// ───────────────────────────── Login form ─────────────────────────────

async function handleLoginSubmit(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const emailInput = form.querySelector('#login-email');
  const passwordInput = form.querySelector('#login-password');
  const email = String(emailInput?.value || '').trim();
  const password = String(passwordInput?.value || '');

  if (!email) {
    setLoginError('Enter your email address.');
    if (emailInput) emailInput.focus();
    return;
  }
  if (!password) {
    setLoginError('Enter your password.');
    if (passwordInput) passwordInput.focus();
    return;
  }
  if (!supabase) {
    setLoginError('Service unavailable. Please refresh the page.');
    return;
  }

  setLoginError(null);
  setLoginBusy(true, 'Signing in…');

  try {
    let res;
    try {
      res = await fetch('/api/admin-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
        cache: 'no-store',
      });
    } catch {
      throw new Error('Network error — check your connection and try again.');
    }

    let payload = null;
    try { payload = await res.json(); } catch { /* non-JSON body */ }

    if (!res.ok) {
      if ([404, 405, 501].includes(res.status) || !payload) {
        if ([404, 405, 501].includes(res.status)) {
          throw new Error('Sign-in is not available on this server. Run "npm run dev" locally or deploy on Vercel and try again.');
        }
        throw new Error(payload?.message || (res.status === 401 ? 'Invalid email or password.' : 'Could not sign in. Please try again.'));
      }
      throw new Error(payload.message || (res.status === 401 ? 'Invalid email or password.' : 'Could not sign in. Please try again.'));
    }

    if (!payload?.access_token || !payload?.refresh_token) {
      throw new Error('Could not sign in. Please try again.');
    }

    state.skipNextVerify = true;
    const { data, error } = await supabase.auth.setSession({
      access_token: payload.access_token,
      refresh_token: payload.refresh_token,
    });
    if (error || !data?.session) {
      state.skipNextVerify = false;
      throw new Error('Could not start your session. Please try again.');
    }

    if (passwordInput) passwordInput.value = '';
    await handleIncomingSession(data.session);

    // If sign-in did not complete, onAuthenticated already reported why and
    // reset the form; make sure the button is usable again either way.
    if (!state.authenticated) setLoginBusy(false, 'Sign in to dashboard');
  } catch (err) {
    state.skipNextVerify = false;
    setLoginError(err?.message || 'Could not sign in. Please try again.');
    setLoginBusy(false, 'Sign in to dashboard');
  }
}

// ───────────────────────────── Sign out (admin only) ─────────────────────────────

async function handleLogout() {
  const confirmed = await openDialog({
    title: 'Sign out?',
    message: 'You will need to sign in again to manage the dashboard on this device.',
    confirmLabel: 'Sign out',
    tone: 'danger',
    icon: '↪',
  });
  if (!confirmed) return;
  try {
    await supabase.auth.signOut();
  } catch (err) {
    console.error('Sign out failed:', err);
    toast('Could not sign out');
  }
}

// ───────────────────────────── Live loyalty card preview ─────────────────────────────

function parseCssColor(computed) {
  if (!computed) return null;
  const rgb = computed.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?/i);
  if (rgb) {
    return {
      r: Math.round(+rgb[1]),
      g: Math.round(+rgb[2]),
      b: Math.round(+rgb[3]),
      a: rgb[4] === undefined ? 1 : Math.max(0, Math.min(1, +rgb[4])),
    };
  }
  const srgb = computed.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?/i);
  if (srgb) {
    return {
      r: Math.round(+srgb[1] * 255),
      g: Math.round(+srgb[2] * 255),
      b: Math.round(+srgb[3] * 255),
      a: srgb[4] === undefined ? 1 : Math.max(0, Math.min(1, +srgb[4])),
    };
  }
  return null;
}

function channelHex(v) {
  return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
}

function mixWithBlack(rgb, amount) {
  const k = 1 - Math.max(0, Math.min(1, amount));
  return `#${channelHex(rgb.r * k)}${channelHex(rgb.g * k)}${channelHex(rgb.b * k)}`;
}

/**
 * Tint the preview card with the business accent colour, deriving a
 * contrast-safe ink palette (same logic as the customer card). Invalid or
 * translucent values are ignored so the default emerald card is used.
 */
function applyPreviewTheme(value) {
  const card = $('preview-card');
  if (!card) return;
  const props = ['--pc-brand', '--pc-deep', '--pc-ink', '--pc-ink-soft', '--pc-gold'];
  const reset = () => props.forEach(p => card.style.removeProperty(p));

  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 64 || /[;{}]|var\s*\(/i.test(raw)) return reset();
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function' || !CSS.supports('color', raw)) return reset();

  const probe = document.createElement('span');
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  probe.style.color = raw;
  document.body.appendChild(probe);
  const computed = window.getComputedStyle(probe).color;
  probe.remove();

  const rgb = parseCssColor(computed);
  if (!rgb || rgb.a < 0.6) return reset();

  const toLinear = v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const luminance = 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
  // 0.2 is the crossover where dark ink and ivory ink give the best worst-case contrast.
  const useLightInk = luminance < 0.2;

  card.style.setProperty('--pc-brand', raw);
  card.style.setProperty('--pc-deep', mixWithBlack(rgb, 0.55));
  card.style.setProperty('--pc-ink', useLightInk ? '#F7F2E8' : '#10231C');
  card.style.setProperty('--pc-ink-soft', useLightInk ? 'rgba(247, 242, 232, 0.78)' : 'rgba(16, 35, 28, 0.82)');
  card.style.setProperty('--pc-gold', useLightInk ? '#F1D9A7' : '#4F3A10');
}

function setPreviewLogo(url) {
  const el = $('preview-logo');
  if (!el) return;
  const raw = String(url ?? '').trim();
  if (raw) {
    el.style.backgroundImage = bgUrl(raw);
    el.classList.add('pc-mark--img');
    el.textContent = '';
  } else {
    el.style.removeProperty('background-image');
    el.classList.remove('pc-mark--img');
    el.textContent = '★';
  }
}

function renderPreview() {
  const biz = state.business || {};
  const target = Math.max(1, Math.min(60, Math.round(Number(biz.stamp_target) || 6)));
  // Sample progress so the preview shows a lively "halfway there" card.
  const filled = target <= 1 ? 0 : Math.min(target - 1, Math.max(1, Math.round(target / 2)));
  const name = String(biz.name || '').trim() || 'Your Restaurant';
  const reward = String(biz.reward_description || '').trim() || 'A complimentary reward';

  setText('preview-name', name);
  setText('preview-reward', reward);
  setText('preview-plan', 'Collect stamps. Get rewarded.');
  setText('preview-stamp-pill', target === 1 ? '1 stamp' : `${target} stamps`);
  setText('preview-count', String(filled));
  setText('preview-total', `/ ${target}`);

  const fill = $('preview-progress');
  if (fill) {
    const pct = Math.max(0, Math.min(100, Math.round((filled / target) * 100)));
    fill.style.width = `${pct}%`;
  }

  const stamps = $('preview-stamps');
  if (stamps) {
    const shown = Math.min(target, 12);
    stamps.style.setProperty('--stamp-cols', String(shown));
    const frag = document.createDocumentFragment();
    for (let i = 0; i < shown; i++) {
      const s = document.createElement('span');
      s.className = 'pc-stamp' + (i < Math.min(filled, shown) ? ' pc-stamp--on' : '');
      s.textContent = '★';
      frag.appendChild(s);
    }
    stamps.textContent = '';
    stamps.appendChild(frag);
  }

  setPreviewLogo(biz.logo_url);
  applyPreviewTheme(biz.accent_color);
}

// ───────────────────────────── Counter QR ─────────────────────────────

function ensureQrScript() {
  if (window.QRCode && typeof window.QRCode.toCanvas === 'function') return Promise.resolve(true);
  if (!qrScriptPromise) {
    qrScriptPromise = new Promise(resolve => {
      const s = document.createElement('script');
      s.src = QR_SCRIPT_URL;
      s.async = true;
      s.crossOrigin = 'anonymous';
      s.addEventListener('load', () => resolve(!!(window.QRCode && window.QRCode.toCanvas)));
      s.addEventListener('error', () => {
        qrScriptPromise = null; // allow a retry on the next render
        resolve(false);
      });
      document.head.appendChild(s);
    });
  }
  return qrScriptPromise;
}

function showQrFallback(box, customerUrl) {
  box.textContent = '';
  const a = document.createElement('a');
  a.href = customerUrl;
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = 'Open customer card';
  box.appendChild(a);
}

let qrDrawToken = 0;

function renderCustomerSiteQr() {
  const box = $('admin-site-qr');
  const urlEl = $('admin-site-url');
  if (!box) return;

  const slug = state.business?.slug || state.staff?.slug || '';
  if (!slug) {
    box.textContent = 'No slug';
    if (urlEl) urlEl.textContent = 'Business slug unavailable';
    const copyBtn = $('copy-site-url');
    if (copyBtn) copyBtn.disabled = true;
    return;
  }

  // Resolve against the document base so a <base> injected for "/admin" (no
  // trailing slash) or a sub-path deployment still points at the customer site.
  const customerUrl = new URL(`../index.html?b=${encodeURIComponent(slug)}`, document.baseURI || window.location.href).href;
  state.customerUrl = customerUrl;
  if (urlEl) urlEl.textContent = customerUrl;
  const copyBtn = $('copy-site-url');
  if (copyBtn) copyBtn.disabled = false;
  const siteLink = $('customer-site-link');
  if (siteLink) siteLink.href = customerUrl;

  if (box.dataset.url === customerUrl && box.querySelector('canvas')) return;

  box.dataset.url = customerUrl;
  box.textContent = 'Generating QR…';
  const token = ++qrDrawToken;

  ensureQrScript().then(ok => {
    if (token !== qrDrawToken || box.dataset.url !== customerUrl) return;
    if (!ok || !window.QRCode || typeof window.QRCode.toCanvas !== 'function') {
      showQrFallback(box, customerUrl);
      return;
    }
    const canvas = document.createElement('canvas');
    window.QRCode.toCanvas(canvas, customerUrl, {
      width: 168,
      margin: 1,
      color: { dark: '#142B23', light: '#FFFFFF' },
    }).then(() => {
      if (token !== qrDrawToken || box.dataset.url !== customerUrl) return;
      box.textContent = '';
      box.appendChild(canvas);
    }).catch(err => {
      console.error('QR generation failed:', err);
      showQrFallback(box, customerUrl);
    });
  });
}

function legacyCopyText(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

async function copyCustomerLink() {
  const btn = $('copy-site-url');
  const url = state.customerUrl || ($('admin-site-url')?.textContent || '').trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    toast('Customer link is not available yet');
    return;
  }
  let copied = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(url);
      copied = true;
    }
  } catch { copied = false; }
  if (!copied) copied = legacyCopyText(url);

  if (copied) {
    toast('Customer link copied');
    if (btn) {
      setBtnLabel(btn, 'Copied');
      setTimeout(() => { if (btn.isConnected) setBtnLabel(btn, 'Copy link'); }, 1800);
    }
  } else {
    toast('Could not copy — select the link and copy it manually');
  }
}

// ───────────────────────────── Shell & navigation ─────────────────────────────

function renderShell() {
  const biz = state.business || {};
  const staff = state.staff || {};
  const isOwner = staff.role === 'owner';
  const bizName = String(biz.name || '').trim() || 'Restaurant';
  const displayName = String(staff.username || staff.email || (isOwner ? 'Owner' : 'Staff')).trim();

  setText('business-name', bizName);
  setText('staff-name', isOwner ? 'Owner' : 'Staff');
  setText('staff-chip-name', displayName);
  setText('staff-chip-role', isOwner ? 'Owner account' : 'Staff account');
  const chip = document.querySelector('.user-chip');
  if (chip) chip.title = staff.email || displayName;
  const avatar = $('staff-avatar');
  if (avatar) {
    const first = (displayName.replace(/^[^A-Za-z0-9]+/, '')[0]) || (isOwner ? 'O' : 'S');
    avatar.textContent = first.toUpperCase();
  }
  const logo = $('admin-logo');
  if (logo) logo.title = bizName;
  setLogo(logo, biz.logo_url);
  document.title = `${bizName} — Admin`;

  const today = $('today-label');
  if (today) {
    today.textContent = new Date().toLocaleDateString(undefined, {
      weekday: 'long', day: 'numeric', month: 'long',
    });
  }

  document.querySelectorAll('[data-owner-only]').forEach(el => {
    el.hidden = !isOwner;
  });

  renderPreview();
  renderCustomerSiteQr();
  startPendingWatcher();
}

async function loadView(view) {
  const isOwner = state.staff?.role === 'owner';
  if (OWNER_VIEWS.has(view) && !isOwner) {
    toast('Only the owner can open that section');
    return;
  }

  state.view = view;

  document.querySelectorAll('[data-view]').forEach(b => {
    const active = b.dataset.view === view;
    b.classList.toggle('nav-active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });

  document.querySelectorAll('.view').forEach(v => {
    v.hidden = v.id !== `view-${view}`;
  });

  if (window.scrollY > 0) {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }

  const section = $(`view-${view}`);
  if (section) section.setAttribute('aria-busy', 'true');

  try {
    if (view === 'overview') await loadOverview();
    else if (view === 'pending') await loadPending();
    else if (view === 'customers') await loadCustomers();
    else if (view === 'history') await loadHistory();
    else if (view === 'rewards') await loadRewards();
    else if (view === 'audit') await loadAudit();
    else if (view === 'staff') await loadStaff();
  } catch (err) {
    console.error(`Failed to load view "${view}":`, err);
    toast(`Could not load ${view}`);
  } finally {
    if (section) section.removeAttribute('aria-busy');
  }
}

// ───────────────────────────── Overview ─────────────────────────────

async function loadOverview() {
  const bizId = state.business?.id;
  if (!bizId) return;
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const results = await Promise.all([
    supabase.from('customers').select('*', { count: 'exact', head: true }).eq('business_id', bizId),
    supabase.from('rewards').select('*', { count: 'exact', head: true }).eq('business_id', bizId).eq('status', 'available'),
    supabase.from('stamp_requests').select('*', { count: 'exact', head: true }).eq('business_id', bizId).eq('status', 'pending'),
    supabase.from('stamp_ledger').select('*', { count: 'exact', head: true }).eq('business_id', bizId).eq('type', 'award').gte('created_at', startOfDay.toISOString()),
  ]);

  const failed = results.find(r => r.error);
  if (failed) {
    console.error('loadOverview failed:', failed.error);
    toast('Could not load overview');
    return;
  }

  const [customers, availableRewards, pendingReq, todayStamps] = results.map(r => r.count ?? 0);

  setText('stat-customers', String(customers));
  setText('stat-stamps-today', String(todayStamps));
  setText('stat-rewards', String(availableRewards));
  setText('stat-pending', String(pendingReq));
  updatePendingBadge(pendingReq);
}

// ───────────────────────────── Pending ─────────────────────────────

async function loadPending() {
  if (!state.business?.id) return;
  const { data, error } = await supabase
    .from('stamp_requests')
    .select(`id, status, note, created_at,
             loyalty_cards(card_token, customers(name)),
             staff_users!requested_by(username, email)`)
    .eq('business_id', state.business.id)
    .eq('status', 'pending')
    .order('created_at', { ascending: false });

  if (error) {
    console.error(error);
    toast('Could not load pending requests');
    return;
  }
  state.data.pending = data || [];
  updatePendingBadge(state.data.pending.length);
  renderPending();
}

function renderPending() {
  const container = $('pending-list');
  if (!container) return;
  container.textContent = '';

  if (!state.data.pending.length) {
    container.innerHTML = `
      <div class="empty empty-state">
        <span class="empty-icon" aria-hidden="true">✓</span>
        <strong>All caught up</strong>
        <span>No pending stamp requests right now.</span>
      </div>`;
    return;
  }

  const canApprove = state.staff?.role === 'owner' || !!state.staff?.can_approve;

  state.data.pending.forEach(req => {
    const el = document.createElement('div');
    el.className = 'request-card';
    const customerName = req.loyalty_cards?.customers?.name || 'Customer';
    const staffName = req.staff_users?.username || req.staff_users?.email;
    const sourceLabel = staffName
      ? `Requested by ${escapeHtml(staffName)}`
      : 'Customer requested via app';
    const initial = (String(customerName).trim()[0] || '?').toUpperCase();
    const reqId = escapeHtml(req.id);

    el.innerHTML = `
      <div class="request-info">
        <span class="request-avatar" aria-hidden="true">${escapeHtml(initial)}</span>
        <div class="request-text">
          <strong>${escapeHtml(customerName)}</strong>
          <span class="muted">${sourceLabel} · ${escapeHtml(formatTime(req.created_at))}</span>
          ${req.note ? `<span class="note">${escapeHtml(req.note)}</span>` : ''}
        </div>
      </div>
      <div class="request-actions">
        ${canApprove ? `
          <button class="btn btn--sm btn--primary" type="button" data-approve="${reqId}">Accept stamp</button>
          <button class="btn btn--sm btn--ghost" type="button" data-reject="${reqId}">Decline</button>
        ` : '<span class="muted">Awaiting owner</span>'}
      </div>`;
    container.appendChild(el);
  });
}

async function approveRequest(id, btn) {
  if (!id || !btn) return;
  btn.disabled = true;
  btn.textContent = 'Approving…';
  try {
    const { data, error } = await supabase.rpc('admin_approve_stamp_request', { p_request_id: id });
    if (error) throw error;
    toast(data?.reward_unlocked ? 'Stamp accepted — reward unlocked!' : 'Stamp accepted and awarded');
    await loadPending();
    await loadOverview();
  } catch (err) {
    console.error(err);
    toast(String(err?.message || '').includes('CYCLE_COMPLETE')
      ? 'Customer already has a reward waiting. Redeem it first.'
      : 'Could not approve request');
    if (btn.isConnected) {
      btn.disabled = false;
      btn.textContent = 'Accept stamp';
    }
  }
}

async function rejectRequest(id, btn) {
  if (!id || !btn) return;
  btn.disabled = true;
  btn.textContent = 'Declining…';
  try {
    const { error } = await supabase.rpc('admin_reject_stamp_request', {
      p_request_id: id, p_reason: null,
    });
    if (error) throw error;
    toast('Request declined');
    await loadPending();
    await loadOverview();
  } catch (err) {
    console.error(err);
    toast('Could not decline request');
    if (btn.isConnected) {
      btn.disabled = false;
      btn.textContent = 'Decline';
    }
  }
}

let pendingPollTimer = null;
let seenPendingIds = new Set();
let pendingInitialised = false;

function updatePendingBadge(count) {
  const badge = $('pending-badge');
  if (!badge) return;
  const n = Number(count) || 0;
  if (n > 0) {
    badge.textContent = String(n);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

function startPendingWatcher() {
  if (pendingPollTimer) return;
  pendingPollTimer = setInterval(async () => {
    if (!state.authenticated || state.authInProgress || !state.business?.id) return;
    if (document.hidden) return;
    try {
      const { data, error } = await supabase
        .from('stamp_requests')
        .select(`id, created_at, loyalty_cards(customers(name))`)
        .eq('business_id', state.business.id)
        .eq('status', 'pending')
        .order('created_at', { ascending: false });

      if (error || !Array.isArray(data) || !state.authenticated) return;

      updatePendingBadge(data.length);

      const currentIds = new Set(data.map(r => r.id));
      let hasNew = false;

      if (pendingInitialised) {
        for (const r of data) {
          if (!seenPendingIds.has(r.id)) {
            hasNew = true;
            const name = r.loyalty_cards?.customers?.name || 'A customer';
            toast(`New stamp request from ${name}`);
          }
        }
      }

      const setChanged = !pendingInitialised ||
        data.length !== seenPendingIds.size ||
        data.some(r => !seenPendingIds.has(r.id));

      seenPendingIds = currentIds;
      pendingInitialised = true;

      if (state.view === 'pending' && (hasNew || setChanged)) {
        await loadPending();
      } else if (state.view === 'overview') {
        setText('stat-pending', String(data.length));
      }
    } catch (err) {
      console.error('Pending watcher failed:', err);
    }
  }, 4000);
}

async function refreshPending(btn) {
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
  }
  try {
    await loadPending();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }
}

// ───────────────────────────── Customers ─────────────────────────────

async function loadCustomers() {
  if (!state.business?.id) return;
  const { data, error } = await supabase
    .from('customers')
    .select(`id, name, marketing_consent, status, created_at,
             loyalty_cards(id, card_token, cycle, rewards(id, status))`)
    .eq('business_id', state.business.id)
    .order('created_at', { ascending: false })
    .limit(200);

  if (error) {
    console.error(error);
    toast('Could not load customers');
    return;
  }
  state.data.customers = data || [];
  renderCustomers();
}

function renderCustomers() {
  const tbody = $('customers-body');
  if (!tbody) return;
  tbody.textContent = '';

  if (!state.data.customers.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">No customers yet.</td></tr>';
    return;
  }

  state.data.customers.forEach(c => {
    // PostgREST returns a one-to-many embed as an array, but a unique FK on
    // loyalty_cards.customer_id would make it a single object — accept both.
    const card = Array.isArray(c.loyalty_cards) ? c.loyalty_cards[0] : c.loyalty_cards;
    // Rewards hang off the card (not directly off the customer) in the schema.
    const rewards = Array.isArray(card?.rewards)
      ? card.rewards
      : card?.rewards ? [card.rewards] : [];
    const available = rewards.filter(r => r.status === 'available').length;
    const token = card?.card_token || '';

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(c.name || '—')}</td>
      <td><code>${escapeHtml(token ? token.slice(0, 14) + '…' : '—')}</code></td>
      <td>${available > 0
        ? '<span class="pill pill--gold">Reward ready</span>'
        : '<span class="pill">Collecting</span>'}</td>
      <td>${escapeHtml(formatDate(c.created_at))}</td>
      <td>${token
        ? `<button class="btn btn--sm btn--ghost" type="button" data-new-request="${escapeHtml(token)}">+ Stamp</button>`
        : '—'}</td>`;
    tbody.appendChild(tr);
  });
}

// ───────────────────────────── History ─────────────────────────────

async function loadHistory() {
  if (!state.business?.id) return;
  const { data, error } = await supabase
    .from('stamp_ledger')
    .select(`id, type, stamp_number, cycle, reason, created_at,
             loyalty_cards(customers(name)),
             staff_users(username, email)`)
    .eq('business_id', state.business.id)
    .order('created_at', { ascending: false })
    .limit(150);

  if (error) {
    console.error(error);
    toast('Could not load stamp history');
    return;
  }
  state.data.history = data || [];
  renderHistory();
}

function renderHistory() {
  const tbody = $('history-body');
  if (!tbody) return;
  tbody.textContent = '';

  if (!state.data.history.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty">No history yet.</td></tr>';
    return;
  }

  state.data.history.forEach(h => {
    const name = h.loyalty_cards?.customers?.name || '—';
    const staff = h.staff_users?.username || h.staff_users?.email || '—';
    const label = h.type === 'award'
      ? `Stamp ${h.stamp_number}`
      : h.type === 'reverse' ? 'Reversal' : (h.type || 'Unknown');
    const pillClass = h.type === 'award' ? 'pill--green' : 'pill--grey';
    const canReverse = state.staff?.role === 'owner' && h.type === 'award';

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(name)}</td>
      <td><span class="pill ${pillClass}">${escapeHtml(label)}</span></td>
      <td>${escapeHtml(staff)}</td>
      <td>${h.reason ? escapeHtml(h.reason) : '—'}</td>
      <td>${escapeHtml(formatTime(h.created_at))}</td>
      <td>${canReverse
        ? `<button class="btn btn--sm btn--ghost" type="button" data-reverse="${escapeHtml(h.id)}">Reverse</button>`
        : '—'}</td>`;
    tbody.appendChild(tr);
  });
}

async function reverseStamp(id, btn) {
  if (!id || !btn) return;

  const reason = await openDialog({
    title: 'Reverse this stamp?',
    message: 'The stamp is removed from the customer’s card. The reversal and your reason are recorded in the ledger and audit trail.',
    confirmLabel: 'Reverse stamp',
    tone: 'danger',
    icon: '↺',
    requireReason: true,
    reasonLabel: 'Reason (required)',
    reasonPlaceholder: 'e.g. Stamp added by mistake',
  });
  if (typeof reason !== 'string') return;

  btn.disabled = true;
  btn.textContent = 'Reversing…';
  try {
    const { error } = await supabase.rpc('admin_reverse_stamp', {
      p_ledger_id: id,
      p_reason: reason,
    });
    if (error) throw error;
    toast('Stamp reversed');
    await loadHistory();
  } catch (err) {
    console.error(err);
    toast('Could not reverse stamp');
    if (btn.isConnected) {
      btn.disabled = false;
      btn.textContent = 'Reverse';
    }
  }
}

// ───────────────────────────── Rewards ─────────────────────────────

async function loadRewards() {
  if (!state.business?.id) return;
  const { data, error } = await supabase
    .from('rewards')
    .select(`id, status, reward_description, unlocked_at, redeemed_at,
             loyalty_cards(customers(name))`)
    .eq('business_id', state.business.id)
    .order('unlocked_at', { ascending: false })
    .limit(150);

  if (error) {
    console.error(error);
    toast('Could not load rewards');
    return;
  }
  state.data.rewards = data || [];
  renderRewards();
}

function renderRewards() {
  const tbody = $('rewards-body');
  if (!tbody) return;
  tbody.textContent = '';

  if (!state.data.rewards.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">No rewards yet.</td></tr>';
    return;
  }

  state.data.rewards.forEach(r => {
    const name = r.loyalty_cards?.customers?.name || '—';
    const status = r.status === 'available'
      ? '<span class="pill pill--gold">Available</span>'
      : r.status === 'redeemed'
        ? '<span class="pill pill--grey">Redeemed</span>'
        : `<span class="pill">${escapeHtml(r.status || '—')}</span>`;

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(name)}</td>
      <td>${escapeHtml(r.reward_description || '—')}</td>
      <td>${status}</td>
      <td>${r.status === 'available'
        ? `<button class="btn btn--sm btn--primary" type="button" data-redeem="${escapeHtml(r.id)}">Redeem</button>`
        : escapeHtml(formatDate(r.redeemed_at || r.unlocked_at))}</td>`;
    tbody.appendChild(tr);
  });
}

async function redeemReward(id, btn) {
  if (!id || !btn) return;

  const confirmed = await openDialog({
    title: 'Redeem this reward?',
    message: 'Mark this reward as redeemed? This starts a new cycle for the customer.',
    confirmLabel: 'Redeem reward',
    tone: 'gold',
    icon: '★',
  });
  if (!confirmed) return;

  btn.disabled = true;
  btn.textContent = 'Redeeming…';
  try {
    const { error } = await supabase.rpc('admin_redeem_reward', { p_reward_id: id });
    if (error) throw error;
    toast('Reward redeemed');
    await loadRewards();
    await loadOverview();
  } catch (err) {
    console.error(err);
    toast('Could not redeem reward');
    if (btn.isConnected) {
      btn.disabled = false;
      btn.textContent = 'Redeem';
    }
  }
}

// ───────────────────────────── Audit ─────────────────────────────

async function loadAudit() {
  if (!state.business?.id) return;
  const { data, error } = await supabase
    .from('audit_logs')
    .select('id, action, actor_id, target_id, metadata, created_at')
    .eq('business_id', state.business.id)
    .order('created_at', { ascending: false })
    .limit(150);

  if (error) {
    console.error(error);
    toast('Could not load audit logs');
    return;
  }
  state.data.audit = data || [];
  renderAudit();
}

function renderAudit() {
  const tbody = $('audit-body');
  if (!tbody) return;
  tbody.textContent = '';

  if (!state.data.audit.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">No audit events yet.</td></tr>';
    return;
  }

  state.data.audit.forEach(a => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(a.action || '—')}</td>
      <td><code>${escapeHtml(String(a.actor_id || '—').slice(0, 8))}</code></td>
      <td><code>${escapeHtml(String(a.target_id || '—').slice(0, 8))}</code></td>
      <td>${escapeHtml(formatTime(a.created_at))}</td>`;
    tbody.appendChild(tr);
  });
}

// ───────────────────────────── Staff ─────────────────────────────

async function loadStaff() {
  if (!state.business?.id) return;
  const { data, error } = await supabase
    .from('staff_users')
    .select('id, email, username, role, status, can_approve, created_at')
    .eq('business_id', state.business.id)
    .order('created_at', { ascending: true });

  if (error) {
    console.error(error);
    toast('Could not load staff');
    return;
  }
  state.data.staffList = data || [];
  renderStaff();
}

function renderStaff() {
  const tbody = $('staff-body');
  if (!tbody) return;
  tbody.textContent = '';

  if (!state.data.staffList.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">No staff yet.</td></tr>';
    return;
  }

  state.data.staffList.forEach(s => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(s.email || s.username || '—')}</td>
      <td>${escapeHtml(s.role || '—')}</td>
      <td>${s.can_approve ? 'Yes' : 'No'}</td>
      <td><span class="pill pill--${s.status === 'active' ? 'green' : 'grey'}">${escapeHtml(s.status || 'unknown')}</span></td>
      <td>${escapeHtml(formatDate(s.created_at))}</td>`;
    tbody.appendChild(tr);
  });
}

// ───────────────────────────── Row actions ─────────────────────────────

async function createStampRequest(token, btn) {
  if (!token || !btn) return;
  btn.disabled = true;
  btn.textContent = 'Creating…';
  try {
    const { error } = await supabase.rpc('admin_create_stamp_request', {
      p_card_token: token, p_note: null,
    });
    if (error) throw error;
    toast('Stamp request created — approve in Pending');
    await loadOverview();
  } catch (err) {
    console.error(err);
    toast('Could not create request');
    if (btn.isConnected) {
      btn.disabled = false;
      btn.textContent = '+ Stamp';
    }
  }
}

async function handleDelegatedClick(e) {
  if (!(e.target instanceof Element)) return;
  const target = e.target;

  const approveBtn = target.closest('[data-approve]');
  if (approveBtn) { await approveRequest(approveBtn.dataset.approve, approveBtn); return; }

  const rejectBtn = target.closest('[data-reject]');
  if (rejectBtn) { await rejectRequest(rejectBtn.dataset.reject, rejectBtn); return; }

  const redeemBtn = target.closest('[data-redeem]');
  if (redeemBtn) { await redeemReward(redeemBtn.dataset.redeem, redeemBtn); return; }

  const reverseBtn = target.closest('[data-reverse]');
  if (reverseBtn) { await reverseStamp(reverseBtn.dataset.reverse, reverseBtn); return; }

  const newReqBtn = target.closest('[data-new-request]');
  if (newReqBtn) { await createStampRequest(newReqBtn.dataset.newRequest, newReqBtn); }
}

// ───────────────────────────── Wiring & go ─────────────────────────────

function initUi() {
  motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  initDialog();
  initTilt();

  const form = $('login-form');
  if (form) form.addEventListener('submit', handleLoginSubmit);

  const toggle = $('toggle-password');
  if (toggle) {
    toggle.addEventListener('click', () => {
      setPasswordVisible(toggle.getAttribute('aria-pressed') !== 'true');
    });
  }

  const logout = $('logout-btn');
  if (logout) logout.addEventListener('click', handleLogout);
  const logoutMobile = $('logout-btn-mobile');
  if (logoutMobile) logoutMobile.addEventListener('click', handleLogout);

  document.querySelectorAll('[data-view]').forEach(btn => {
    btn.addEventListener('click', () => loadView(btn.dataset.view));
  });

  const copy = $('copy-site-url');
  if (copy) copy.addEventListener('click', copyCustomerLink);

  const refresh = $('refresh-pending');
  if (refresh) refresh.addEventListener('click', () => refreshPending(refresh));

  document.addEventListener('click', handleDelegatedClick);
}

initUi();
boot().catch(bootFailed);
