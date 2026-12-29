/* ═══════════════════════════════════════════════════════════════
   Omni.sitee — Admin Dashboard (Owner & Staff Studio)
   Owners and staff CAN sign out (opposite of the customer app).

   Sign-in flow:
     1. The login form posts the email + password to /api/admin?action=login.
     2. That Vercel Function checks them against OWNER_* / STAFF_N_* env
        vars, upserts the staff_users row and sets an HttpOnly session cookie.
     3. The cookie identifies the staff member and business on every request;
        /api/admin?action=session restores the dashboard after a reload.
   =═══════════════════════════════════════════════════════════════ */

const ADMIN_API_URL = '/api/admin';
const QR_SCRIPT_URL = new URL('../vendor/qrcode.min.js', import.meta.url).href;
const OWNER_VIEWS = new Set(['staff', 'audit']);

let motionQuery = null;
let qrScriptPromise = null;

const state = {
  staff: null,
  business: null,
  view: 'overview',
  authenticated: false,
  authInProgress: false,
  customerUrl: '',
  customersFilter: '',
  data: { pending: [], customers: [], history: [], rewards: [], audit: [], staffList: [] },
};

function apiError(message, { code = 'REQUEST_FAILED', status = 0 } = {}) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

/**
 * Call the admin API. The HttpOnly session cookie is sent automatically; a 401
 * on any action other than login/session means the session expired, so the UI is
 * reset to the sign-in screen while the error is still thrown to the caller.
 */
async function adminApi(action, { method = 'GET', params = {}, body } = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const init = {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  };
  if (method !== 'GET' && method !== 'HEAD') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }

  let res;
  try {
    res = await fetch(`${ADMIN_API_URL}?${qs.toString()}`, init);
  } catch {
    throw apiError('Could not reach the server. Check your connection and try again.', {
      code: 'NETWORK_ERROR',
    });
  }

  let payload = null;
  try { payload = await res.json(); } catch { /* non-JSON error page */ }

  if (!res.ok) {
    const err = apiError(
      String(payload?.message || payload?.error || `Request failed (${res.status}).`),
      { code: String(payload?.error || 'REQUEST_FAILED'), status: res.status },
    );
    if (res.status === 401 && action !== 'login' && action !== 'session') {
      sessionExpired();
    }
    throw err;
  }
  return payload ?? {};
}

function sessionExpired() {
  stopPendingWatcher();
  showLogin();
  setLoginError('Your session has expired. Please sign in again.');
}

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

// Compact number formatting for stat tiles: 1234 → 1.2k, 1200000 → 1.2M.
function fmt(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  if (Math.abs(n) < 1000) return String(n);
  if (Math.abs(n) < 1_000_000) return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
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

// ───────────────────────────── Session boot ─────────────────────────────

async function boot() {
  try {
    // Cookies are HttpOnly, so the server — not localStorage — is the source of
    // truth for whether this browser still has a valid staff session.
    const payload = await adminApi('session', { method: 'GET' });
    await enterDashboard(payload.staff, payload.business);
  } catch (err) {
    if (err?.status === 401 || err?.code === 'UNAUTHENTICATED') {
      showLogin();
      return;
    }
    console.error('Boot failed:', err);
    showLogin();
    if ([404, 405, 501].includes(err?.status)) {
      setLoginError('Sign-in is not available on this server. Run "npm run dev" locally or deploy on Vercel and try again.');
    } else if (err?.code === 'NETWORK_ERROR') {
      setLoginError('Could not reach the server. Check your connection and refresh the page.');
    } else {
      setLoginError('Service unavailable — check your configuration and refresh the page.');
    }
    const btn = $('login-submit');
    if (btn) btn.disabled = true;
  }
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
  state.customersFilter = '';
  const search = $('customers-search');
  if (search) search.value = '';
  setText('customers-count', '');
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

  stopPendingWatcher();
  state.staff = null;
  state.business = null;
  state.view = 'overview';
  state.authenticated = false;
  state.authInProgress = false;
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
 * Show the dashboard for an authenticated staff member + business payload
 * returned by /api/admin?action=session or ?action=login.
 */
async function enterDashboard(staff, business) {
  if (!staff?.id || !business?.id) {
    throw apiError('The server returned an incomplete account payload.', { code: 'BAD_SESSION' });
  }
  if (state.authInProgress) return;
  state.authInProgress = true;

  try {
    state.staff = staff;
    state.business = business;
    state.authenticated = true;
    state.view = 'overview';

    const loginScreen = $('login-screen');
    const dash = $('dashboard-screen');
    if (loginScreen) loginScreen.hidden = true;
    if (dash) dash.hidden = false;
    document.body.classList.add('is-authed');
    setLoginError(null);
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
    console.error('Opening dashboard failed:', err);
    showLogin();
    setLoginError('Could not open the dashboard. Please sign in again.');
  } finally {
    state.authInProgress = false;
  }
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

  setLoginError(null);
  setLoginBusy(true, 'Signing in…');

  try {
    const payload = await adminApi('login', {
      method: 'POST',
      body: { email, password },
    });
    if (!payload?.staff || !payload?.business) {
      throw apiError('Could not sign in. Please try again.');
    }

    if (passwordInput) passwordInput.value = '';
    await enterDashboard(payload.staff, payload.business);

    // If sign-in did not complete, enterDashboard already reset the form; make
    // sure the button is usable again either way.
    if (!state.authenticated) setLoginBusy(false, 'Sign in to dashboard');
  } catch (err) {
    let message = err?.message || 'Could not sign in. Please try again.';
    if ([404, 405, 501].includes(err?.status)) {
      message = 'Sign-in is not available on this server. Run "npm run dev" locally or deploy on Vercel and try again.';
    } else if (err?.code === 'NETWORK_ERROR') {
      message = 'Network error — check your connection and try again.';
    }
    setLoginError(message);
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
    await adminApi('logout', { method: 'POST' });
  } catch (err) {
    console.error('Sign out failed:', err);
    // 401 means the server session was already gone — treat it as signed out.
    if (err?.status !== 401 && err?.code !== 'UNAUTHENTICATED') {
      toast('Could not sign out');
      return;
    }
  }
  stopPendingWatcher();
  showLogin();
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

  const slug = state.business?.slug || '';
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
    else if (view === 'insights') await loadInsights();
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

async function loadOverview({ silent = false } = {}) {
  if (!state.business?.id) return;
  let payload;
  try {
    // Counts are scoped to the signed-in business by the server (never by a
    // client-supplied business_id), and "today" uses BUSINESS_TIMEZONE
    // (default Asia/Kolkata).
    payload = await adminApi('overview');
  } catch (err) {
    if (!silent) {
      console.error('loadOverview failed:', err);
      if (err?.code !== 'UNAUTHENTICATED') toast('Could not load overview');
    }
    return;
  }

  const customers = Number(payload.customers) || 0;
  const availableRewards = Number(payload.rewards_available) || 0;
  const pendingReq = Number(payload.pending) || 0;
  const todayStamps = Number(payload.stamps_today) || 0;

  setText('stat-customers', String(customers));
  setText('stat-stamps-today', String(todayStamps));
  setText('stat-rewards', String(availableRewards));
  setText('stat-pending', String(pendingReq));
  updatePendingBadge(pendingReq);
}

// ───────────────────────────── Pending ─────────────────────────────

async function loadPending() {
  if (!state.business?.id) return;
  let payload;
  try {
    payload = await adminApi('pending');
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') toast('Could not load pending requests');
    return;
  }
  state.data.pending = Array.isArray(payload.requests) ? payload.requests : [];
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
    const customerName = req.customer?.name || 'Customer';
    const staffName = req.staff?.username || req.staff?.email;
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
  let succeeded = false;
  try {
    const result = await adminApi('approve', { method: 'POST', body: { requestId: id } });
    succeeded = true;
    toast(result?.reward_unlocked ? 'Stamp accepted — reward unlocked!' : 'Stamp accepted and awarded');
    await loadPending();
    await loadOverview();
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') {
      toast(err?.code === 'CYCLE_COMPLETE'
        ? 'Customer already has a reward waiting. Redeem it first.'
        : err?.code === 'CUSTOMER_INACTIVE'
          ? 'This customer is inactive'
          : 'Could not approve request');
    }
  } finally {
    // If the reload failed the old row is still on screen; put the button back so
    // the action can be retried. On success the row was re-rendered or removed.
    if (!succeeded && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = 'Accept stamp';
    }
  }
}

async function rejectRequest(id, btn) {
  if (!id || !btn) return;
  btn.disabled = true;
  btn.textContent = 'Declining…';
  let succeeded = false;
  try {
    await adminApi('reject', { method: 'POST', body: { requestId: id } });
    succeeded = true;
    toast('Request declined');
    await loadPending();
    await loadOverview();
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') {
      toast(err?.code === 'REQUEST_NOT_PENDING'
        ? 'This request was already handled'
        : 'Could not decline request');
    }
  } finally {
    if (!succeeded && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = 'Decline';
    }
  }
}

let pendingPollTimer = null;
let pendingPollBusy = false;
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

function stopPendingWatcher() {
  if (!pendingPollTimer) return;
  clearInterval(pendingPollTimer);
  pendingPollTimer = null;
}

function startPendingWatcher() {
  if (pendingPollTimer) return;
  pendingPollTimer = setInterval(async () => {
    if (pendingPollBusy) return;
    if (!state.authenticated || state.authInProgress || !state.business?.id) return;
    if (document.hidden) return;
    pendingPollBusy = true;
    try {
      const payload = await adminApi('pending');
      const data = Array.isArray(payload.requests) ? payload.requests : null;
      if (!data || !state.authenticated) return;

      updatePendingBadge(data.length);

      const currentIds = new Set(data.map(r => r.id));
      let hasNew = false;

      if (pendingInitialised) {
        for (const r of data) {
          if (!seenPendingIds.has(r.id)) {
            hasNew = true;
            const name = r.customer?.name || 'A customer';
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
        // Other admins may approve/redeem at any time; refresh the other
        // overview counters on the same cadence without error toasts.
        await loadOverview({ silent: true });
      }
    } catch (err) {
      // A 401 already reset the UI through sessionExpired(); stay quiet about it.
      if (err?.code !== 'UNAUTHENTICATED') console.error('Pending watcher failed:', err);
    } finally {
      pendingPollBusy = false;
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
  let payload;
  try {
    payload = await adminApi('customers');
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') toast('Could not load customers');
    return;
  }
  state.data.customers = Array.isArray(payload.customers) ? payload.customers : [];
  renderCustomers();
}

function renderCustomers() {
  const tbody = $('customers-body');
  if (!tbody) return;
  tbody.textContent = '';

  const all = state.data.customers;
  const filter = state.customersFilter.trim().toLowerCase();
  const customers = filter
    ? all.filter((c) => String(c.name || '').toLowerCase().includes(filter))
    : all;

  // Surface how many match so a no-result search is obvious rather than a blank table.
  setText('customers-count', filter ? `${customers.length} of ${all.length}` : `${all.length}`);

  if (!all.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">No customers yet.</td></tr>';
    return;
  }

  if (!customers.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty">No customers match “${escapeHtml(state.customersFilter)}”.</td></tr>`;
    return;
  }

  customers.forEach(c => {
    const cardId = c.card_id || '';
    const inactive = c.status && c.status !== 'active';
    const available = Number(c.available_rewards) || 0;

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(c.name || '—')}</td>
      <td><code>${escapeHtml(cardId ? cardId.slice(0, 8) + '…' : '—')}</code></td>
      <td>${inactive
        ? '<span class="pill pill--grey">Inactive</span>'
        : available > 0
          ? '<span class="pill pill--gold">Reward ready</span>'
          : '<span class="pill">Collecting</span>'}</td>
      <td>${escapeHtml(formatDate(c.created_at))}</td>
      <td>${cardId && !inactive
        ? `<button class="btn btn--sm btn--ghost" type="button" data-new-request="${escapeHtml(cardId)}">+ Stamp</button>`
        : '—'}</td>`;
    tbody.appendChild(tr);
  });
}

// ───────────────────────────── History ─────────────────────────────

async function loadHistory() {
  if (!state.business?.id) return;
  let payload;
  try {
    payload = await adminApi('history');
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') toast('Could not load stamp history');
    return;
  }
  state.data.history = Array.isArray(payload.entries) ? payload.entries : [];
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
    const name = h.customer?.name || '—';
    const staff = h.staff?.username || h.staff?.email || '—';
    const isAward = h.type === 'award';
    const label = isAward
      ? `Stamp ${h.stamp_number}${h.reversed ? ' · reversed' : ''}`
      : h.type === 'reverse' ? 'Reversal' : (h.type || 'Unknown');
    const pillClass = isAward ? (h.reversed ? 'pill--grey' : 'pill--green') : 'pill--grey';
    // A stamp can only be reversed once; the server rejects a second attempt and
    // already-reversed awards must not offer the action again.
    const canReverse = state.staff?.role === 'owner' && isAward && !h.reversed;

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
  let succeeded = false;
  try {
    await adminApi('reverse', {
      method: 'POST',
      body: { ledgerId: id, reason },
    });
    succeeded = true;
    toast('Stamp reversed');
    await loadHistory();
    await loadOverview();
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') {
      toast(err?.code === 'ALREADY_REVERSED' ? 'This stamp was already reversed' : 'Could not reverse stamp');
    }
  } finally {
    if (!succeeded && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = 'Reverse';
    }
  }
}

// ───────────────────────────── Rewards ─────────────────────────────

async function loadRewards() {
  if (!state.business?.id) return;
  let payload;
  try {
    payload = await adminApi('rewards');
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') toast('Could not load rewards');
    return;
  }
  state.data.rewards = Array.isArray(payload.rewards) ? payload.rewards : [];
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
    const name = r.customer_name || r.customer?.name || '—';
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
  let succeeded = false;
  try {
    await adminApi('redeem', { method: 'POST', body: { rewardId: id } });
    succeeded = true;
    toast('Reward redeemed');
    await loadRewards();
    await loadOverview();
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') {
      toast(err?.code === 'REWARD_NOT_AVAILABLE'
        ? 'This reward has already been redeemed'
        : 'Could not redeem reward');
    }
  } finally {
    if (!succeeded && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = 'Redeem';
    }
  }
}

// ───────────────────────────── Insights ─────────────────────────────

async function loadInsights() {
  if (!state.business?.id) return;
  let payload;
  try {
    payload = await adminApi('insights');
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') toast('Could not load insights');
    return;
  }
  state.data.insights = payload;
  renderInsights(payload);
}

function renderInsights(data) {
  renderInsightsStats(data);
  renderInsightsChart(data);
  renderTopCustomers(data);
  renderGlance(data);
}

function renderInsightsStats(data) {
  const host = $('insights-stats');
  if (!host) return;
  const t = data.totals || {};
  const peak = data.peak;
  const tiles = [
    { label: 'Stamps collected', value: fmt(t.stamps), icon: '★' },
    { label: 'Rewards ready', value: fmt(t.rewards_available), icon: '🎁' },
    { label: 'Members', value: fmt(t.customers), icon: '👥' },
    { label: 'Referrals qualified', value: fmt(t.referrals_qualified), icon: '✨' },
    { label: 'Approval rate', value: `${Math.round((t.approval_rate || 0) * 100)}%`, icon: '✓' },
    { label: 'Best day', value: peak ? peak.stamps : 0, sub: peak ? peak.label : '—', icon: '📈' },
  ];
  host.textContent = '';
  const frag = document.createDocumentFragment();
  tiles.forEach((tile, i) => {
    const el = document.createElement('div');
    el.className = 'stat-card insight-tile';
    el.style.setProperty('--i', String(Math.min(i, 5)));
    el.innerHTML = `
      <span class="stat-icon" aria-hidden="true">${tile.icon}</span>
      <div class="stat-body">
        <span class="stat-value">${escapeHtml(String(tile.value))}</span>
        <span class="stat-label">${escapeHtml(tile.label)}</span>
        ${tile.sub ? `<span class="stat-sub">${escapeHtml(tile.sub)}</span>` : ''}
      </div>`;
    frag.appendChild(el);
  });
  host.appendChild(frag);

  const peakEl = $('insights-peak');
  if (peakEl && peak) {
    peakEl.textContent = `Peak: ${peak.stamps} on ${peak.label}`;
  } else if (peakEl) {
    peakEl.textContent = '';
  }
}

function renderInsightsChart(data) {
  const svg = $('stamps-chart');
  if (!svg) return;
  const series = (data.series || []).map((d) => ({
    ...d,
    stamps: Number(d.stamps) || 0,
    customers: Number(d.customers) || 0,
  }));

  const W = 700, H = 240;
  const padL = 34, padR = 12, padT = 16, padB = 30;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const maxStamps = Math.max(1, ...series.map((d) => d.stamps));
  const maxCustomers = Math.max(1, ...series.map((d) => d.customers));
  // Scale both series to the same axis so relative volume is comparable.
  const axisMax = Math.max(maxStamps, maxCustomers);

  const barW = innerW / series.length;
  const gap = Math.min(10, barW * 0.35);
  const groups = series.map((d, i) => {
    const x = padL + i * barW;
    const barH = innerH * (d.stamps / axisMax);
    const cx = x + (barW - gap) / 2;
    const cy = padT + innerH - barH;
    return { ...d, x, cx, cy, barH, cw: barW - gap };
  });

  // Gridlines + Y labels
  const ticks = 4;
  let grid = '';
  for (let t = 0; t <= ticks; t++) {
    const y = padT + (innerH / ticks) * t;
    const val = Math.round(axisMax * (1 - t / ticks));
    grid += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="chart-grid"/>`;
    grid += `<text x="${padL - 8}" y="${y + 4}" class="chart-axis">${val}</text>`;
  }

  // Bars
  let bars = '';
  groups.forEach((g) => {
    bars += `<rect x="${g.cx}" y="${g.cy}" width="${g.cw}" height="${Math.max(0, g.barH)}" rx="4" class="chart-bar">
      <animate attributeName="height" from="0" to="${Math.max(0, g.barH)}" dur="0.6s" begin="${g.x * 0.0008}s" fill="freeze"/>
      <animate attributeName="y" from="${padT + innerH}" to="${g.cy}" dur="0.6s" begin="${g.x * 0.0008}s" fill="freeze"/>
    </rect>`;
  });

  // X labels (every other to avoid crowding)
  let labels = '';
  groups.forEach((g, i) => {
    if (i % 2 === 0 || i === groups.length - 1) {
      const cx = g.x + barW / 2;
      labels += `<text x="${cx}" y="${H - 8}" class="chart-axis" text-anchor="middle">${escapeHtml(g.label)}</text>`;
    }
  });

  const defs = `<defs>
    <linearGradient id="barGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#F1D9A7"/>
      <stop offset="55%" stop-color="#C9A76B"/>
      <stop offset="100%" stop-color="#A5834A"/>
    </linearGradient>
  </defs>`;

  svg.innerHTML = `${defs}${grid}${bars}${labels}`;
  svg.setAttribute('aria-label',
    `Bar chart: stamps collected per day over the last 14 days, ranging from 0 to ${axisMax}`);
}

function renderTopCustomers(data) {
  const host = $('top-customers');
  if (!host) return;
  const list = data.top_customers || [];
  if (!list.length) {
    host.innerHTML = '<li class="top-empty">No stamps collected yet.</li>';
    return;
  }
  const max = Math.max(1, ...list.map((c) => c.stamps));
  host.textContent = '';
  list.forEach((c, i) => {
    const li = document.createElement('li');
    li.className = 'top-item';
    li.style.setProperty('--i', String(Math.min(i, 5)));
    const pct = Math.round((c.stamps / max) * 100);
    li.innerHTML = `
      <span class="top-rank">${i + 1}</span>
      <div class="top-info">
        <span class="top-name">${escapeHtml(c.name || '—')}</span>
        <span class="top-bar"><span class="top-bar-fill" style="width:${pct}%"></span></span>
      </div>
      <span class="top-stamps">${escapeHtml(String(c.stamps))}</span>`;
    host.appendChild(li);
  });
}

function renderGlance(data) {
  const host = $('glance-list');
  if (!host) return;
  const t = data.totals || {};
  const rows = [
    { label: 'Total stamps', value: fmt(t.stamps) },
    { label: 'Rewards available', value: fmt(t.rewards_available) },
    { label: 'Members', value: fmt(t.customers) },
    { label: 'Referrals qualified', value: fmt(t.referrals_qualified) },
    { label: 'Approval rate', value: `${Math.round((t.approval_rate || 0) * 100)}%` },
  ];
  host.textContent = '';
  const frag = document.createDocumentFragment();
  rows.forEach((r) => {
    const el = document.createElement('div');
    el.className = 'glance-row';
    el.innerHTML = `
      <span class="glance-label">${escapeHtml(r.label)}</span>
      <span class="glance-value">${escapeHtml(r.value)}</span>`;
    frag.appendChild(el);
  });
  host.appendChild(frag);
}

async function handleExport(type, btn) {
  if (!type) return;
  if (btn) {
    btn.disabled = true;
    const label = btn.querySelector('.btn-label')?.textContent || 'Exporting…';
    btn.querySelector('.btn-label').textContent = 'Exporting…';
  }
  try {
    const payload = await adminApi('export', { body: { type } });
    const csv = payload.csv || '';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = payload.filename || `loyalty-${type}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`Exported ${type}`);
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') toast('Could not export data');
  } finally {
    if (btn && btn.isConnected) {
      btn.disabled = false;
      const label = btn.dataset.export === 'customers' ? 'Export customers' : 'Export history';
      btn.querySelector('.btn-label').textContent = label;
    }
  }
}

// ───────────────────────────── Audit ─────────────────────────────

async function loadAudit() {
  if (!state.business?.id) return;
  let payload;
  try {
    payload = await adminApi('audit');
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') toast('Could not load audit logs');
    return;
  }
  state.data.audit = Array.isArray(payload.entries) ? payload.entries : [];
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
  let payload;
  try {
    payload = await adminApi('staff');
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') toast('Could not load staff');
    return;
  }
  state.data.staffList = Array.isArray(payload.staff) ? payload.staff : [];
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

async function createStampRequest(cardId, btn) {
  if (!cardId || !btn) return;
  btn.disabled = true;
  btn.textContent = 'Creating…';
  try {
    await adminApi('create-request', { method: 'POST', body: { cardId } });
    // Keep the button disabled and relabel it: the request is now pending and a
    // second click would only be rejected with REQUEST_PENDING.
    btn.textContent = 'Requested';
    toast('Stamp request created — approve in Pending');
    await loadOverview();
  } catch (err) {
    console.error(err);
    if (err?.code !== 'UNAUTHENTICATED') {
      const messages = {
        REQUEST_PENDING: 'This card already has a pending request',
        CYCLE_COMPLETE: 'Customer already has a reward waiting. Redeem it first.',
        CUSTOMER_INACTIVE: 'This customer is inactive',
        CARD_NOT_FOUND: 'This card could not be found',
      };
      toast(messages[err?.code] || 'Could not create request');
    }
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
  if (newReqBtn) { await createStampRequest(newReqBtn.dataset.newRequest, newReqBtn); return; }

  const exportBtn = target.closest('[data-export]');
  if (exportBtn) { await handleExport(exportBtn.dataset.export, exportBtn); }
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

  const search = $('customers-search');
  if (search) {
    search.addEventListener('input', () => {
      state.customersFilter = search.value;
      renderCustomers();
    });
  }

  document.addEventListener('click', handleDelegatedClick);
}

initUi();
boot().catch(err => {
  console.error('Admin boot failed:', err);
  showLogin();
  setLoginError('Service unavailable — check your configuration and refresh the page.');
  setLoginBusy(false, 'Sign in to dashboard');
  const btn = $('login-submit');
  if (btn) btn.disabled = true;
});
