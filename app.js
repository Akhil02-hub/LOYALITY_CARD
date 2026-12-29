/* Omni.sitee — Customer Loyalty Card
 *
 * IMPORTANT PRODUCT RULE:
 * Once a customer joins, their session is PERMANENT.
 * There is NO logout, NO sign-out, NO session expiry.
 * The card token is stored in localStorage and never cleared by the app.
 * Recovery happens only through phone-based re-registration.
 */

// ───────────────────────────── API ─────────────────────────────

const API_URL = '/api/customer';

/**
 * Call the customer API. Successful responses return parsed JSON; failures throw
 * an Error carrying the server's error code (err.code) and HTTP status.
 */
async function api(action, { method = 'POST', params = {}, body } = {}) {
    const qs = new URLSearchParams({ action, ...params });
    const init = {
        method,
        cache: 'no-store',
        headers: { Accept: 'application/json' },
    };
    if (method !== 'GET' && method !== 'HEAD') {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body ?? {});
    }

    let res;
    try {
        res = await fetch(`${API_URL}?${qs.toString()}`, init);
    } catch {
        const err = new Error('Could not reach the server. Check your connection and try again.');
        err.code = 'NETWORK_ERROR';
        throw err;
    }

    let payload = null;
    try { payload = await res.json(); } catch { /* non-JSON error page */ }
    if (!res.ok) {
        const err = new Error(String(payload?.message || payload?.error || `Request failed (${res.status}).`));
        err.code = String(payload?.error || 'REQUEST_FAILED');
        err.status = res.status;
        throw err;
    }
    return payload;
}

function isApiError(err, code) {
    return err?.code === code || String(err?.message || '').includes(code);
}

async function boot() {
    await init();
}

// ───────────────────────────── State ─────────────────────────────

const STORAGE_KEY = 'omni_card_token_v1';
const motionQuery = window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

// Scope the "verified" flag per card token: verifying on business A must not
// unlock the identity gate on business B (or any other card this device holds).
function verifiedKey() {
    return `omni_verified_v1:${state.token || 'anon'}`;
}

/**
 * True when the current card's identity gate has been satisfied.
 * Migrates the legacy single-key flag ('omni_verified_v1' = '1') written by
 * builds before the per-card scope. Without this, any customer who verified on
 * the old code is re-prompted for login on every load as soon as their card
 * has a single stamp.
 */
function isVerified() {
    if (localStorage.getItem(verifiedKey()) === '1') return true;
    if (localStorage.getItem('omni_verified_v1') === '1') {
        localStorage.setItem(verifiedKey(), '1');
        // Consume the device-wide legacy flag so a different card added to this
        // device later still has to pass its own identity check.
        localStorage.removeItem('omni_verified_v1');
        return true;
    }
    return false;
}

const state = {
    token: null,
    refCode: null,
    loginContext: null,
    business: null,
    card: null,
    customer: null,
    balance: 0,
    reward: null,
    history: [],
    referral: null,
    achievements: null,
    pollTimer: null,
    hasLoadedOnce: false,
    pendingBalance: 0,
    pendingRequest: false,
    lastRequest: null,
    inactive: false,
};

// ───────────────────────────── Boot ─────────────────────────────

async function init() {
    const url = new URL(window.location.href);
    const slug = url.searchParams.get('b') || 'default';
    const queryToken = url.searchParams.get('t');
    const refParam = url.searchParams.get('ref');

    // Avatar picker is bound once at boot; the picker modal lives in the DOM
    // regardless of which screen is active.
    setupAvatarPicker();

    // 1. Token in URL → adopt permanently, then clean the URL
    if (queryToken) {
        localStorage.setItem(STORAGE_KEY, queryToken);
        url.searchParams.delete('t');
        // Sandboxed iframes and cross-origin embeds throw on replaceState; aborting
        // init() after the token was already stored would leave the user on a blank page.
        try { window.history.replaceState({}, '', url.toString()); } catch { /* ignore */ }
        state.token = queryToken;
        await showCard();
        return;
    }

    // 2. Referral link + no stored card → identity check (name + phone) FIRST
    if (refParam && !localStorage.getItem(STORAGE_KEY)) {
        state.refCode = refParam;
        await showLogin('referral');
        return;
    }

    // 3. Stored token → show card (first-badge gate may still ask to verify)
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
        // A referral param on a device that already has a card would sit in the URL
        // forever. If storage is later cleared, the stale ref would misroute the user
        // into referral registration for a card they already own. Strip it now.
        if (refParam) {
            url.searchParams.delete('ref');
            try { window.history.replaceState({}, '', url.toString()); } catch { /* ignore */ }
        }
        state.token = stored;
        await showCard();
        return;
    }

    // 4. Otherwise → onboarding
    await showOnboarding(slug);
}

// ───────────────────────────── Onboarding ─────────────────────────────

async function showOnboarding(slug) {
    state.hasLoadedOnce = false;
    state.business = null;
    document.getElementById('screen-login').hidden = true;
    document.getElementById('screen-card').hidden = true;
    document.getElementById('screen-onboarding').hidden = false;
    dismissLoader();

    // The button stays disabled until the programme has loaded. handleRegister is
    // bound once at module load (below), so even an Enter-key submit during loading
    // is intercepted instead of doing a native POST to the static server.
    const submitBtn = document.getElementById('reg-submit');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.setAttribute('aria-busy', 'true');
        setBtnLabel(submitBtn, 'Loading programme…');
    }
    const errEl = document.getElementById('reg-error');
    if (errEl) errEl.hidden = true;

    const params = new URLSearchParams(window.location.search);
    state.refCode = params.get('ref') || null;

    try {
        const data = await api('programme', { method: 'GET', params: { slug } });
        if (!data) throw new Error('PROGRAMME_NOT_FOUND');
        state.business = data;
        renderBrand(data);
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.removeAttribute('aria-busy');
            setBtnLabel(submitBtn, 'Join the programme');
        }
        focusScreen('screen-onboarding');
    } catch (err) {
        console.error(err);
        const notFound = isApiError(err, 'PROGRAMME_NOT_FOUND');
        showError(notFound
            ? `No active programme found for "${slug}". Check the ?b= parameter or create a business with that slug.`
            : 'This programme is not available right now.');
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.removeAttribute('aria-busy');
            setBtnLabel(submitBtn, 'Join the programme');
        }
        focusScreen('screen-onboarding');
    }
}

function renderBrand(b) {
    const name = applyBrandTheme(b);
    document.getElementById('onboarding-name').textContent = name;
    document.title = `${name} — Loyalty Card`;

    const sub = document.getElementById('onboarding-sub');
    const target = Math.max(0, Number(b?.stamp_target) || 0);
    if (sub && target > 0) {
        const reward = String(b?.reward_description || '').trim();
        const rewardLine = reward
            ? (reward.endsWith('.') || reward.endsWith('!') ? reward : `${reward}.`)
            : 'Get rewarded.';
        const qualifying = String(b?.qualifying_product || '').trim();
        const qualifyingLine = qualifying ? ` on ${qualifying}` : '';
        sub.textContent = `Collect ${target} stamps${qualifyingLine}. ${rewardLine}`;
    }
}

async function handleRegister(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const name = form.querySelector('#reg-name').value.trim();
    const phoneRaw = form.querySelector('#reg-phone').value.trim();
    const phone = normalizePhone(phoneRaw);
    const terms = form.querySelector('#reg-terms').checked;
    const marketing = form.querySelector('#reg-marketing').checked;
    const errEl = form.querySelector('#reg-error');
    const btn = form.querySelector('#reg-submit');

    errEl.hidden = true;

    if (name.length < 2) return showError('Please enter your name.');
    if (!phone) return showError('Please enter a valid mobile number, including country code.');
    if (!terms) return showError('Please accept the terms to continue.');
    if (!state.business?.slug) return showError('This programme is not available right now.');

    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    setBtnLabel(btn, 'Joining…');

    try {
        const data = await api('register', {
            body: {
                slug: state.business.slug,
                name,
                phone,
                marketing_consent: marketing,
                referral_code: state.refCode,
            },
        });
        if (!data?.card_token) throw new Error('Registration failed');

        // PERMANENT: stored forever, never cleared
        localStorage.setItem(STORAGE_KEY, data.card_token);
        state.token = data.card_token;
        state.refCode = null;
        // Verified flag is scoped to THIS card. The customer just typed name + phone
        // for this card, but a different card on the same device still needs its own
        // identity check.
        localStorage.setItem(verifiedKey(), '1');
        await showCard();
    } catch (err) {
        console.error(err);
        const known = err?.status && err.status < 500 && err.code !== 'NETWORK_ERROR';
        showError(known ? err.message : 'Could not join. Please try again.');
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
        setBtnLabel(btn, 'Join the programme');
    }
}

function showError(msg) {
    const el = document.getElementById('reg-error');
    if (!el) return;
    el.hidden = false;
    el.textContent = msg;
    requestAnimationFrame(() => { if (!el.hidden) el.textContent = msg; });
}

async function showLogin(context) {
    // Polling while the gate is up wastes 240 RPCs/hour on a slow mobile link and
    // keeps state.balance racing with the identity flow. showCard() restarts it.
    stopPolling();
    state.loginContext = context;
    state.hasLoadedOnce = false;
    document.getElementById('screen-onboarding').hidden = true;
    document.getElementById('screen-card').hidden = true;
    document.getElementById('screen-login').hidden = false;

    document.getElementById('login-name').value = '';
    document.getElementById('login-phone').value = '';
    document.getElementById('login-form-error').hidden = true;
    const termsEl = document.getElementById('login-terms');
    const marketingEl = document.getElementById('login-marketing');
    if (termsEl) termsEl.checked = false;
    if (marketingEl) marketingEl.checked = false;
    const btn = document.getElementById('login-submit-btn');
    const idleLabel = context === 'referral' ? 'Join and open card' : 'Verify and open card';
    // Stay disabled until the programme has loaded (below), so a fast submit
    // cannot hit an empty state.business and show a misleading error.
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    setBtnLabel(btn, 'Loading programme…');
    dismissLoader();

    if (!state.business) {
        const slug = new URL(window.location.href).searchParams.get('b') || 'default';
        try {
            const data = await api('programme', { method: 'GET', params: { slug } });
            if (!data) throw new Error('PROGRAMME_NOT_FOUND');
            state.business = data;
        } catch (err) {
            console.error(err);
            const notFound = isApiError(err, 'PROGRAMME_NOT_FOUND');
            showLoginError(notFound
                ? `No active programme found for "${slug}". Check the ?b= parameter.`
                : 'This programme is not available right now.');
            const submitBtn = document.getElementById('login-submit-btn');
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.removeAttribute('aria-busy');
                setBtnLabel(submitBtn, idleLabel);
            }
            focusScreen('screen-login');
            return;
        }
    }

    const isReferral = context === 'referral';
    applyBrandTheme(state.business);

    const reason = document.getElementById('login-reason');
    if (reason) {
        // The gate fires for any balance >= 1, not only for the literal first stamp.
        const stamps = Number(state.pendingBalance || state.balance) || 0;
        reason.textContent = isReferral
            ? 'You were invited by a friend. Enter your name and mobile number to claim the referral.'
            : stamps > 1
                ? `You have ${stamps} stamps on this card. Confirm your name and mobile number to open it.`
                : 'You earned your first stamp. Confirm your name and mobile number to open your card.';
    }

    // A referral recipient is definitionally a NEW user. "Sign in" / "Verify" reads
    // like an existing-account screen and kills referral conversion — parameterise.
    const kickerEl = document.querySelector('#screen-login .brand-kicker');
    if (kickerEl) kickerEl.textContent = isReferral ? 'Welcome, friend' : "Verify it's you";
    const titleEl = document.getElementById('login-heading');
    if (titleEl) {
        titleEl.textContent = isReferral ? 'Join via your friend' : "Verify it's you";
    }
    setBtnLabel(btn, isReferral ? 'Join and open card' : 'Verify and open card');

    // Referral context creates a real customer record, so the consent block must be
    // visible and enforceable. The identity-gate context never registers anyone, so the
    // checkboxes stay hidden there.
    const consentBlock = document.getElementById('login-consent');
    const marketingBlock = document.getElementById('login-marketing-consent');
    if (consentBlock) consentBlock.hidden = !isReferral;
    if (marketingBlock) marketingBlock.hidden = !isReferral;
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    focusScreen('screen-login');
}

async function handleLogin(e) {
    e.preventDefault();
    const name = document.getElementById('login-name').value.trim();
    const phone = normalizePhone(document.getElementById('login-phone').value);
    const btn = document.getElementById('login-submit-btn');
    document.getElementById('login-form-error').hidden = true;

    if (!state.business) return showLoginError('This programme is not available right now.');
    if (name.length < 2) return showLoginError('Please enter your name.');
    if (!phone) return showLoginError('Please enter a valid mobile number, including country code.');

    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    setBtnLabel(btn, state.loginContext === 'referral' ? 'Joining…' : 'Verifying…');

    try {
        if (state.loginContext === 'referral') {
            // Recover the code if module state is stale (bfcache / back-forward nav).
            const refFromUrl = new URL(window.location.href).searchParams.get('ref');
            const referralCode = state.refCode || refFromUrl;
            if (!referralCode) throw new Error('REFERRAL_MISSING');

            // Consent must be explicit on this path too — it registers a real customer.
            // Fail closed: a missing checkbox means the markup regressed, so refuse to
            // register rather than silently skipping consent (DPDP compliance).
            const termsEl = document.getElementById('login-terms');
            if (!termsEl || !termsEl.checked) throw new Error('TERMS_REQUIRED');

            const marketingEl = document.getElementById('login-marketing');

            const data = await api('register', {
                body: {
                    slug: state.business.slug,
                    name,
                    phone,
                    marketing_consent: !!(marketingEl && marketingEl.checked),
                    referral_code: referralCode,
                },
            });
            if (!data?.card_token) throw new Error('LOGIN_FAILED');

            localStorage.setItem(STORAGE_KEY, data.card_token);
            state.token = data.card_token;
            state.refCode = null;
            localStorage.setItem(verifiedKey(), '1');

            const url = new URL(window.location.href);
            url.searchParams.delete('ref');
            // replaceState throws in sandboxed iframes/cross-origin embeds.
            try { window.history.replaceState({}, '', url.toString()); } catch { /* ignore */ }

            document.getElementById('screen-login').hidden = true;
            await showCard();
        } else {
            // Phone is the credential; the typed name is verified too so a leaked token
            // cannot be opened by someone who only knows the phone number.
            const result = await api('login', {
                body: { token: state.token, phone, name },
            });
            if (!result?.customer_id) throw new Error('LOGIN_FAILED');

            localStorage.setItem(verifiedKey(), '1');
            document.getElementById('screen-login').hidden = true;
            await showCard();
        }
    } catch (err) {
        console.error(err);
        const msg = String(err?.message || '');
        const code = String(err?.code || '');
        if (msg.includes('REFERRAL_MISSING') || code === 'REFERRAL_MISSING') {
            showLoginError('This referral link is invalid or expired. Ask your friend to resend it.');
        } else if (msg.includes('TERMS_REQUIRED') || code === 'TERMS_REQUIRED') {
            showLoginError('Please accept the terms to continue.');
        } else if (code === 'REFERRAL_INVALID') {
            showLoginError('This referral link is invalid or expired. Ask your friend to resend it.');
        } else if (code === 'PHONE_EXISTS') {
            showLoginError(err.message || 'This mobile number is already registered. Ask staff for help.');
        } else if (code === 'LOGIN_MISMATCH' || code === 'NAME_MISMATCH' || code === 'CARD_NOT_FOUND') {
            showLoginError('Those details do not match this card.');
        } else if (err?.status && err.status < 500 && code !== 'NETWORK_ERROR' && err.message) {
            showLoginError(err.message);
        } else {
            showLoginError('Could not sign in. Please try again.');
        }
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
        setBtnLabel(btn, state.loginContext === 'referral' ? 'Join and open card' : 'Verify and open card');
    }
}

function showLoginError(msg) {
    const el = document.getElementById('login-form-error');
    if (el) {
        el.hidden = false;
        el.textContent = msg;
        requestAnimationFrame(() => { if (!el.hidden) el.textContent = msg; });
    }
    const btn = document.getElementById('login-submit-btn');
    if (btn) {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
        setBtnLabel(btn, state.loginContext === 'referral' ? 'Join and open card' : 'Verify and open card');
    }
}

// ───────────────────────────── Card ─────────────────────────────

async function showCard() {
    state.loginContext = null;
    document.getElementById('screen-login').hidden = true;
    document.getElementById('screen-onboarding').hidden = true;
    document.getElementById('screen-card').hidden = false;
    dismissLoader();
    focusScreen('screen-card');
    await refreshCard();
    // refreshCard() may have opened the first-badge identity gate instead.
    if (!state.loginContext && !state.inactive) startPolling();
}

function showInactiveCard() {
    state.inactive = true;
    state.pendingRequest = false;
    stopPolling();
    if (requestWatchTimer) {
        clearInterval(requestWatchTimer);
        requestWatchTimer = null;
    }
    const banner = document.getElementById('reward-banner');
    if (banner) banner.hidden = true;
    const progressEl = document.getElementById('card-progress-text');
    if (progressEl) progressEl.textContent = 'This loyalty card is inactive. Please contact the business.';
    const hintEl = document.getElementById('card-hint');
    if (hintEl) hintEl.textContent = '';
    const btn = document.getElementById('request-stamp-btn');
    if (btn) {
        btn.disabled = true;
        setBtnLabel(btn, 'Card inactive');
    }
    const status = document.getElementById('request-status');
    if (status) status.textContent = '';
    const grid = document.getElementById('stamp-grid');
    if (grid) {
        grid.dataset.sig = '';
        grid.textContent = '';
    }
    toast('This loyalty card is inactive. Please contact the business.');
}

let refreshSeq = 0;

async function refreshCard() {
    // Two refreshes can overlap (poll + request watcher + visibilitychange). Only the
    // newest request may write state, so a slow earlier response cannot roll the card
    // back or replay an animation.
    const seq = ++refreshSeq;
    try {
        const data = await api('card', { body: { token: state.token } });
        if (seq !== refreshSeq) return;
        if (!data || !data.business || !data.customer) throw new Error('CARD_DATA_INCOMPLETE');

        state.inactive = false;
        const prevBalance = state.balance;
        const prevReward = !!state.reward;
        const nextBalance = Number(data.balance) || 0;
        const nextReward = data.reward || null;

        // First-badge identity gate: after the first approved stamp the customer
        // must confirm name + mobile number once before opening the card.
        // state.balance is deliberately NOT updated here — the pending stamp has to
        // survive the login round-trip, otherwise the "Stamp N collected!" animation
        // (and any multi-stamp jump) is lost when refreshCard() runs again.
        if (!state.loginContext && nextBalance >= 1 && !isVerified()) {
            state.business = data.business;
            state.customer = data.customer;
            state.card = data.card || state.card;
            state.pendingBalance = nextBalance;
            // hasLoadedOnce is intentionally NOT set here. The customer has not seen the
            // card yet — the first post-verification refresh must be a fresh load, or a
            // staff-created card with 5 stamps would celebrate "5 stamps collected!" on
            // the very first view.
            await showLogin('first-badge');
            return;
        }

        state.business = data.business;
        state.card = data.card || state.card;
        state.customer = data.customer;
        state.balance = nextBalance;
        state.reward = nextReward;
        state.history = Array.isArray(data.history) ? data.history : [];
        state.referral = data.referral || null;
        state.achievements = data.achievements || null;
        state.pendingRequest = !!data.pending_request;
        state.lastRequest = data.last_request || null;
        state.pendingBalance = 0;

        renderCard();
        renderAchievements();
        if (state.hasLoadedOnce) {
            if (nextBalance > prevBalance) {
                animateStamps(prevBalance + 1, nextBalance);
            }
            if (nextReward && !prevReward) {
                toast('Reward unlocked!');
                celebrateReward();
            }
        }
        state.hasLoadedOnce = true;
    } catch (err) {
        if (seq !== refreshSeq) return;
        if (err?.code === 'CUSTOMER_INACTIVE') {
            showInactiveCard();
            return;
        }
        console.error(err);
        toast('Could not refresh your card.');
    }
}

function renderCard() {
    const b = state.business;
    const c = state.customer;

    const displayName = String(c?.name || '').trim();
    document.getElementById('card-restaurant').textContent = b.name || '';
    document.getElementById('card-greeting').textContent = displayName
        ? `Hello, ${displayName.split(' ')[0]}!`
        : 'Hello!';
    // stamp_target can be missing/NaN if the RPC payload drifts → "NaN more stamps…".
    const target = Math.max(0, Number(b.stamp_target) || 0);
    const balance = Math.max(0, Number(state.balance) || 0);
    const shownBalance = target > 0 ? Math.min(balance, target) : balance;

    // Count — animates up when the value changes after first paint.
    const countEl = document.getElementById('card-count');
    const countTotalEl = document.getElementById('card-count-total');
    if (countTotalEl) countTotalEl.textContent = target > 0 ? `/ ${target}` : '';
    if (countEl) animateCount(countEl, shownBalance);

    const remaining = Math.max(0, target - balance);
    let progressText;
    if (state.reward) progressText = 'Your reward is ready. Show this card to redeem it.';
    else if (target <= 0) progressText = 'Start collecting stamps.';
    else if (remaining === 1) progressText = 'One more stamp to unlock your reward.';
    else if (balance === 0) progressText = `Earn ${target} stamps to unlock a reward.`;
    else progressText = `${remaining} more stamps to unlock your reward.`;
    const progressEl = document.getElementById('card-progress-text');
    if (progressEl) progressEl.textContent = progressText;

    // Progress bar
    const progress = document.getElementById('card-progress');
    const fill = document.getElementById('card-progress-fill');
    const pct = target > 0 ? Math.min(100, (shownBalance / target) * 100) : 0;
    if (fill) fill.style.width = `${pct}%`;
    if (progress) {
        progress.setAttribute('aria-valuemax', String(target || 1));
        progress.setAttribute('aria-valuenow', String(shownBalance));
        progress.setAttribute('aria-valuetext', target > 0
            ? `${shownBalance} of ${target} stamps collected`
            : 'No stamps collected');
    }

    // Stamps — rebuild only when target/balance changes so polling never interrupts
    // an in-flight pop animation or churns the DOM.
    const grid = document.getElementById('stamp-grid');
    if (grid) {
        const sig = `${target}:${balance}`;
        if (grid.dataset.sig !== sig) {
            grid.dataset.sig = sig;
            grid.innerHTML = '';
            const frag = document.createDocumentFragment();
            for (let i = 1; i <= target; i++) {
                const filled = i <= shownBalance;
                const slot = document.createElement('div');
                slot.className = 'stamp' + (filled ? ' stamp--filled' : '');
                // A bare <div> has no accessible-name mapping — role="img" makes the
                // aria-label actually announce on VoiceOver / TalkBack.
                slot.setAttribute('role', 'img');
                slot.setAttribute('aria-label', filled ? `Stamp ${i} collected` : `Stamp ${i} empty`);
                const inner = document.createElement('span');
                inner.className = 'stamp-inner';
                inner.setAttribute('aria-hidden', 'true');
                inner.textContent = filled ? '✓' : String(i);
                slot.appendChild(inner);
                frag.appendChild(slot);
            }
            grid.appendChild(frag);
        }
    }

    // Reward banner
    const rb = document.getElementById('reward-banner');
    const rewardDesc = document.getElementById('reward-description');
    if (rb && rewardDesc) {
        if (state.reward) {
            rb.hidden = false;
            rewardDesc.textContent = state.reward.description || b.reward_description || 'Reward unlocked';
        } else {
            rb.hidden = true;
            rewardDesc.textContent = '';
        }
    }

    // Hint
    const hintEl = document.getElementById('card-hint');
    if (hintEl) {
        const qualifying = String(b?.qualifying_product || '').trim();
        const collectLine = qualifying ? `collect a stamp on ${qualifying}` : 'collect a stamp';
        hintEl.textContent = state.reward
            ? 'Show this card at the counter to redeem your reward.'
            : `Show this card at the counter to ${collectLine}.`;
    }

    applyBrandTheme(b);

    renderAvatar();
    renderStreak();
    renderHistory();
    renderReferral();
    renderRequestSection();
}

function renderHistory() {
    const list = document.getElementById('history-list');
    if (!list) return;

    // Never trust the RPC's ordering: sort a copy newest-first.
    const sorted = [...state.history].sort((a, b) => {
        const ta = Date.parse(a?.created_at) || 0;
        const tb = Date.parse(b?.created_at) || 0;
        return tb - ta;
    });
    const recent = sorted.slice(0, 10);

    // Polling refreshes the card every 15 s. Only rebuild when the activity really
    // changed, otherwise every tick would replay the entrance animation.
    const sig = recent
        .map(ev => [ev?.id ?? '', ev?.created_at ?? '', ev?.type ?? '', ev?.stamp_number ?? ''].join('\u0001'))
        .join('\u0002');
    if (list.dataset.sig === sig) return;
    list.dataset.sig = sig;

    list.innerHTML = '';
    if (!recent.length) {
        list.innerHTML = '<li class="history-empty">No activity yet.</li>';
        return;
    }

    const frag = document.createDocumentFragment();
    recent.forEach((ev, index) => {
        const li = document.createElement('li');
        li.className = 'history-item';
        li.style.setProperty('--i', String(Math.min(index, 8)));

        const stampNo = ev?.stamp_number;
        const hasStamp = stampNo !== null && stampNo !== undefined && stampNo !== '';

        // Backend naming has drifted (award vs stamp_award, reverse vs stamp_reverse).
        // Substring match so a rename never dumps every row into "Activity".
        const type = String(ev?.type || '').toLowerCase();
        const reverse = type.includes('reverse');
        const label = type.includes('award')
            ? (hasStamp ? `Stamp ${stampNo} collected` : 'Stamp collected')
            : reverse
                ? (hasStamp ? `Stamp ${stampNo} reversed` : 'Stamp reversed')
                : 'Activity';

        // new Date(null) is the epoch (1970-01-01), not Invalid Date — check the field
        // before constructing so a missing created_at does not render "Jan 1" for
        // every legacy row. Same-day entries show a time (more useful and feels live);
        // older entries show a short date.
        const when = ev?.created_at ? new Date(ev.created_at) : null;
        let whenLabel = '';
        if (when && !Number.isNaN(when.getTime())) {
            const isToday = when.toDateString() === new Date().toDateString();
            whenLabel = isToday
                ? when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
                : when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        }

        li.innerHTML = `
      <span class="history-orb${reverse ? ' history-orb--reverse' : ''}" aria-hidden="true">${reverse ? '↺' : '✓'}</span>
      <span class="history-info">
        <span class="history-label">${escapeHtml(label)}</span>
        ${whenLabel ? `<span class="history-date">${escapeHtml(whenLabel)}</span>` : ''}
      </span>
    `;
        frag.appendChild(li);
    });
    list.appendChild(frag);
}

function renderReferral() {
    const linkEl = document.getElementById('referral-link');
    const metaEl = document.getElementById('referral-meta');
    if (!linkEl || !metaEl) return;

    const code = state.referral?.code;
    if (!code) {
        // No referral data (or malformed payload): blank the fields instead of
        // leaving a stale link / "N friends joined" on screen.
        if (linkEl.value) linkEl.value = '';
        if (metaEl.textContent) metaEl.textContent = '';
        return;
    }

    // The card payload's business slug is authoritative for this card. Using
    // the ?b= URL parameter here could build a referral link for the wrong
    // business if a stored card was opened with a mismatched query string.
    const slug = state.business?.slug || new URL(window.location.href).searchParams.get('b') || '';
    const url = `${window.location.origin}${window.location.pathname}?b=${encodeURIComponent(slug)}&ref=${encodeURIComponent(code)}`;
    if (linkEl.value !== url) linkEl.value = url;

    const n = Number(state.referral.qualified_count) || 0;
    const meta = n > 0
        ? `${n} friend${n === 1 ? '' : 's'} joined using your link.`
        : 'No referrals yet.';
    if (metaEl.textContent !== meta) metaEl.textContent = meta;
}

// ───────────────────────────── Avatar & streak ─────────────────────────────

const AVATAR_OPTIONS = ['★', '☕', '🍜', '🍕', '🍰', '🥐', '🍣', '🌮', '🍦', '🍇', '🥑', '🌶️', '🐱', '🐶', '🌸', '⚡', '🔥', '🏆', '✨', '💎'];
const AVATAR_KEY = 'omni_avatar_glyph';
const AVATAR_DEFAULT = '★';

function getAvatar() {
    try { return localStorage.getItem(AVATAR_KEY) || AVATAR_DEFAULT; } catch { return AVATAR_DEFAULT; }
}

function setAvatar(glyph) {
    try { localStorage.setItem(AVATAR_KEY, glyph); } catch { /* storage blocked */ }
    const el = document.getElementById('card-avatar-glyph');
    if (el) el.textContent = glyph;
    const btn = document.getElementById('card-avatar');
    if (btn) btn.title = `Avatar: ${glyph} — click to change`;
}

function renderAvatar() {
    const el = document.getElementById('card-avatar-glyph');
    if (el) el.textContent = getAvatar();
}

function setupAvatarPicker() {
    const modal = document.getElementById('avatar-modal');
    const picker = document.getElementById('avatar-picker');
    const cardAvatar = document.getElementById('card-avatar');
    if (!modal || !picker) return;

    let current = getAvatar();

    if (cardAvatar) {
        cardAvatar.addEventListener('click', () => openAvatarPicker());
    }

    function openAvatarPicker() {
        current = getAvatar();
        picker.textContent = '';
        const frag = document.createDocumentFragment();
        AVATAR_OPTIONS.forEach((glyph, i) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'avatar-option' + (glyph === current ? ' is-selected' : '');
            btn.style.setProperty('--i', String(i));
            btn.textContent = glyph;
            btn.setAttribute('aria-label', `Choose ${glyph} avatar`);
            btn.addEventListener('click', () => {
                current = glyph;
                setAvatar(glyph);
                [...picker.children].forEach((c) => c.classList.remove('is-selected'));
                btn.classList.add('is-selected');
                haptic(8);
                setTimeout(() => closeAvatarPicker(), 180);
            });
            frag.appendChild(btn);
        });
        picker.appendChild(frag);
        modal.hidden = false;
        requestAnimationFrame(() => {
            const first = picker.querySelector('.avatar-option');
            if (first) first.focus();
        });
    }

    function closeAvatarPicker() {
        modal.hidden = true;
    }

    modal.querySelectorAll('[data-avatar-close]').forEach((el) => {
        el.addEventListener('click', closeAvatarPicker);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !modal.hidden) closeAvatarPicker();
    });
}

function renderStreak() {
    const el = document.getElementById('card-streak');
    const textEl = document.getElementById('card-streak-text');
    if (!el || !textEl) return;
    const streak = state.achievements?.streak?.current || 0;
    if (streak >= 2) {
        el.hidden = false;
        textEl.textContent = `${streak}-day streak`;
    } else {
        el.hidden = true;
        textEl.textContent = '';
    }
}

// ───────────────────────────── Achievements / badges ─────────────────────────────

function renderAchievements() {
    const grid = document.getElementById('badge-grid');
    const countEl = document.getElementById('achievements-count');
    if (!grid) return;

    const data = state.achievements;
    if (!data || !Array.isArray(data.badges)) {
        grid.innerHTML = '';
        if (countEl) countEl.textContent = '';
        return;
    }

    const unlockedCount = data.badges.filter((b) => b.unlocked).length;
    if (countEl) {
        countEl.textContent = `${unlockedCount}/${data.badges.length} unlocked`;
    }

    grid.textContent = '';
    const frag = document.createDocumentFragment();
    data.badges.forEach((badge, index) => {
        const el = document.createElement('div');
        el.className = `badge badge--${badge.tier} ${badge.unlocked ? 'badge--unlocked' : 'badge--locked'}`;
        el.style.setProperty('--i', String(Math.min(index, 8)));
        el.setAttribute('role', 'img');
        el.setAttribute('aria-label', `${badge.name}: ${badge.unlocked ? 'unlocked' : `${badge.progress} of ${badge.target}`}`);

        const pct = badge.target > 0 ? Math.min(100, (badge.progress / badge.target) * 100) : 0;
        el.innerHTML = `
      <span class="badge__medal" aria-hidden="true">${escapeHtml(badge.icon)}</span>
      <span class="badge__name">${escapeHtml(badge.name)}</span>
      <span class="badge__desc">${escapeHtml(badge.description)}</span>
      <span class="badge__progress" aria-hidden="true">
        <span class="badge__progress-fill" style="width:${pct}%"></span>
      </span>
    `;
        frag.appendChild(el);
    });
    grid.appendChild(frag);
}

// ───────────────────────────── Stamp request ─────────────────────────────

let requestWatchTimer = null;
let requestWatchCount = 0;

function renderRequestSection() {
    const btn = document.getElementById('request-stamp-btn');
    const status = document.getElementById('request-status');
    if (!btn || !status) return;

    const target = Math.max(0, Number(state.business?.stamp_target) || 0);
    const cycleComplete = target > 0 && state.balance >= target;
    const rewardReady = !!state.reward;

    if (state.pendingRequest) {
        btn.disabled = true;
        setBtnLabel(btn, 'Waiting for staff…');
        status.textContent = 'Request sent. Staff will confirm at the counter.';
        watchRequestResolution();
        return;
    }

    if (rewardReady || cycleComplete) {
        btn.disabled = true;
        setBtnLabel(btn, 'Reward ready');
        status.textContent = 'Show this card to staff to redeem your reward.';
        return;
    }

    btn.disabled = false;
    setBtnLabel(btn, 'Request a stamp');

    const last = state.lastRequest;
    if (last && last.status === 'rejected') {
        status.textContent = 'Your last request was declined. You can ask again.';
    } else if (last && last.status === 'approved') {
        status.textContent = 'Your last stamp was confirmed.';
    } else {
        status.textContent = 'Tap to let staff know you are at the counter.';
    }
}

async function requestStamp() {
    const btn = document.getElementById('request-stamp-btn');
    const status = document.getElementById('request-status');
    if (!btn || btn.disabled) return;

    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    setBtnLabel(btn, 'Sending…');
    if (status) status.textContent = '';

    try {
        await api('request', { body: { token: state.token } });
        state.pendingRequest = true;
        toast('Request sent to staff');
        haptic(10);
        renderRequestSection();
        watchRequestResolution();
    } catch (err) {
        console.error(err);
        const code = String(err?.code || '');
        const msg = String(err?.message || '');
        if (code === 'REQUEST_PENDING' || msg.includes('REQUEST_PENDING')) {
            state.pendingRequest = true;
            renderRequestSection();
            watchRequestResolution();
        } else if (code === 'CYCLE_COMPLETE' || msg.includes('CYCLE_COMPLETE')) {
            if (status) status.textContent = 'Reward ready — ask staff to redeem it.';
            btn.disabled = true;
            setBtnLabel(btn, 'Reward ready');
        } else if (code === 'CUSTOMER_INACTIVE') {
            showInactiveCard();
        } else {
            if (status) status.textContent = 'Could not send the request. Please try again.';
            btn.disabled = false;
            setBtnLabel(btn, 'Request a stamp');
        }
    } finally {
        btn.removeAttribute('aria-busy');
    }
}

function watchRequestResolution() {
    if (requestWatchTimer) return;
    requestWatchCount = 0;
    requestWatchTimer = setInterval(async () => {
        requestWatchCount++;
        if (!state.token || state.loginContext || !state.pendingRequest || state.inactive) {
            clearInterval(requestWatchTimer);
            requestWatchTimer = null;
            return;
        }
        await refreshCard();
        if (!state.pendingRequest || state.inactive || requestWatchCount >= 10) {
            clearInterval(requestWatchTimer);
            requestWatchTimer = null;
        }
    }, 3000);
}

// ───────────────────────────── Animations ─────────────────────────────

const countRafs = new WeakMap();

/** Count-up animation for the stamp counter; first paint is set instantly. */
function animateCount(el, to) {
    const prevRaw = el.dataset.value;
    if (prevRaw === undefined) {
        el.dataset.value = String(to);
        el.textContent = String(to);
        return;
    }
    const from = Number(prevRaw) || 0;
    el.dataset.value = String(to);
    if (from === to) {
        el.textContent = String(to);
        return;
    }
    const pending = countRafs.get(el);
    if (pending) cancelAnimationFrame(pending);
    if (prefersReducedMotion()) {
        el.textContent = String(to);
        return;
    }
    const start = performance.now();
    const dur = 560;
    const step = now => {
        const t = Math.min(1, (now - start) / dur);
        const eased = 1 - Math.pow(1 - t, 3);
        el.textContent = String(Math.round(from + (to - from) * eased));
        if (t < 1) {
            countRafs.set(el, requestAnimationFrame(step));
        } else {
            countRafs.delete(el);
            el.textContent = String(to);
        }
    };
    countRafs.set(el, requestAnimationFrame(step));
}

function animateStamps(from, to) {
    const grid = document.getElementById('stamp-grid');
    if (!grid) return;

    const slots = [];
    for (let n = Math.max(1, from); n <= to; n++) {
        const slot = grid.children[n - 1];
        if (slot) slots.push(slot);
    }
    if (!slots.length) return;

    slots.forEach((slot, idx) => {
        slot.classList.remove('stamp--pop');
        slot.style.setProperty('--pop-delay', `${idx * 110}ms`);
        // Flush styles so re-adding the class restarts the animation reliably.
        void slot.offsetWidth;
        slot.classList.add('stamp--pop');
    });

    const gained = slots.length;
    const status = document.getElementById('stamp-status');
    if (status) {
        status.textContent = gained > 1
            ? `${gained} new stamps collected.`
            : `Stamp ${to} collected.`;
    }
    toast(gained > 1 ? `${gained} stamps collected!` : `Stamp ${to} collected!`);
    haptic(gained > 1 ? [12, 30, 16] : 14);

    const lastSlot = slots[slots.length - 1];
    if (lastSlot) {
        const rect = lastSlot.getBoundingClientRect();
        confetti.burst(rect.left + rect.width / 2, rect.top + rect.height / 2, 42);
    }

    const clearAfter = 950 + slots.length * 110;
    setTimeout(() => slots.forEach(s => s.classList.remove('stamp--pop')), clearAfter);
}

/**
 * Lightweight canvas confetti. Zero dependencies, DPR-capped, auto-stops when the
 * last particle leaves the screen, and never runs under prefers-reduced-motion.
 */
const confetti = (() => {
    const COLORS = ['#C9A76B', '#F1D9A7', '#0F2A21', '#F7F2E8', '#C98F7E', '#FFFFFF'];
    const particles = [];
    let canvas = null;
    let ctx = null;
    let raf = 0;
    let last = 0;
    let dpr = 1;

    function resize() {
        if (!canvas || !ctx) return;
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.max(1, Math.floor(window.innerWidth * dpr));
        canvas.height = Math.max(1, Math.floor(window.innerHeight * dpr));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function ensure() {
        if (ctx) return true;
        canvas = document.getElementById('confetti-canvas');
        if (!canvas) return false;
        ctx = canvas.getContext('2d');
        if (!ctx) return false;
        resize();
        window.addEventListener('resize', () => {
            if (ctx) {
                resize();
                ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
            }
        });
        return true;
    }

    function burst(x, y, count = 36) {
        if (prefersReducedMotion() || !ensure()) return;
        const n = Math.max(1, Math.min(140, count));
        for (let i = 0; i < n; i++) {
            const angle = -Math.PI / 2 + (Math.random() - 0.5) * 2.1;
            const speed = 3.5 + Math.random() * 8.5;
            particles.push({
                x,
                y,
                vx: Math.cos(angle) * speed * (0.8 + Math.random() * 0.5),
                vy: Math.sin(angle) * speed,
                size: 4 + Math.random() * 6,
                ratio: 0.35 + Math.random() * 0.65,
                color: COLORS[(Math.random() * COLORS.length) | 0],
                rot: Math.random() * Math.PI,
                vr: (Math.random() - 0.5) * 0.32,
                life: 0,
                ttl: 75 + Math.random() * 45,
                shape: Math.random() > 0.72 ? 'circle' : 'rect',
            });
        }
        if (particles.length > 420) particles.splice(0, particles.length - 420);
        if (!raf) {
            last = performance.now();
            raf = requestAnimationFrame(loop);
        }
    }

    function loop(now) {
        const dt = Math.min(2.5, Math.max(0.4, (now - last) / 16.667));
        last = now;
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

        for (let i = particles.length - 1; i >= 0; i--) {
            const p = particles[i];
            p.life += dt;
            p.vy += 0.22 * dt;
            p.vx *= Math.pow(0.985, dt);
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.rot += p.vr * dt;

            if (p.life > p.ttl || p.y > window.innerHeight + 40) {
                particles.splice(i, 1);
                continue;
            }

            const fade = Math.min(1, (p.ttl - p.life) / 28);
            const flutter = Math.max(0.25, Math.abs(Math.cos(p.rot * 1.6)));
            ctx.save();
            ctx.globalAlpha = Math.max(0, fade);
            ctx.translate(p.x, p.y);
            ctx.rotate(p.rot);
            ctx.fillStyle = p.color;
            if (p.shape === 'circle') {
                ctx.beginPath();
                ctx.arc(0, 0, p.size * 0.42, 0, Math.PI * 2);
                ctx.fill();
            } else {
                ctx.fillRect(-p.size / 2, (-p.size * p.ratio) / 2, p.size, p.size * p.ratio * flutter);
            }
            ctx.restore();
        }

        if (particles.length) {
            raf = requestAnimationFrame(loop);
        } else {
            raf = 0;
            ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
        }
    }

    return { burst };
})();

function celebrateReward() {
    haptic([12, 40, 20]);
    const card = document.getElementById('loyalty-card');
    if (!card) return;
    const rect = card.getBoundingClientRect();
    confetti.burst(rect.left + rect.width / 2, rect.top + rect.height * 0.32, 84);
    setTimeout(() => {
        confetti.burst(window.innerWidth / 2, window.innerHeight * 0.3, 48);
    }, 180);
}

// ───────────────────────────── Toast ─────────────────────────────

let toastTimer;
function toast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    // Unhide first, then set the text on the next frame — a live region that was
    // display:none when the text arrived is skipped by most screen readers.
    el.hidden = false;
    requestAnimationFrame(() => { el.textContent = msg; });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

// ───────────────────────────── Polling ─────────────────────────────

function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && state.token && !state.loginContext && !state.inactive) {
            refreshCard();
        }
    }, 15000);
}

function stopPolling() {
    if (!state.pollTimer) return;
    clearInterval(state.pollTimer);
    state.pollTimer = null;
}

window.addEventListener('pagehide', stopPolling);

// ───────────────────────────── Events ─────────────────────────────

const registerForm = document.getElementById('register-form');
if (registerForm) registerForm.addEventListener('submit', handleRegister);

const loginForm = document.getElementById('login-form');
if (loginForm) loginForm.addEventListener('submit', handleLogin);

const requestStampBtn = document.getElementById('request-stamp-btn');
if (requestStampBtn) requestStampBtn.addEventListener('click', requestStamp);

let copyResetTimer = null;

document.addEventListener('click', async (e) => {
    // closest() so a nested icon/span inside the button still triggers the handler.
    const copyBtn = e.target instanceof Element ? e.target.closest('#referral-copy') : null;
    if (!copyBtn) return;

    const input = document.getElementById('referral-link');
    if (!input || !input.value) return;

    const value = input.value;
    let copied = false;

    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(value);
            copied = true;
        }
    } catch { /* fall through to the legacy path */ }

    if (!copied) {
        try {
            input.select();
            input.setSelectionRange(0, value.length);
            copied = document.execCommand('copy') === true;
        } catch {
            copied = false;
        }
    }

    if (copied) {
        const label = copyBtn.querySelector('.btn-label');
        copyBtn.classList.add('is-copied');
        copyBtn.setAttribute('aria-label', 'Referral link copied');
        if (label) label.textContent = 'Copied';
        haptic(10);
        clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(() => {
            copyBtn.classList.remove('is-copied');
            copyBtn.setAttribute('aria-label', 'Copy referral link');
            if (label) label.textContent = 'Copy';
        }, 2000);
    }

    toast(copied
        ? 'Referral link copied'
        : 'Could not copy — select the link and copy it manually.');
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.token && !state.loginContext && !state.inactive) {
        startPolling();
        refreshCard();
    }
});

// bfcache restore fires pageshow but not always visibilitychange; without this the
// polling interval stays dead after the user returns via the back button. Only the
// persisted (bfcache) case needs it — a normal load is already handled by boot(),
// and refreshing again there would just double the first customer_get_card call.
window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    if (state.token && !state.loginContext && !state.inactive) {
        startPolling();
        refreshCard();
    }
});

// ───────────────────────────── Utils ─────────────────────────────

/**
 * Normalise a raw phone input to E.164 digits (no +, no spaces).
 * Returns '' when the input cannot plausibly be E.164 — callers treat that as a
 * validation failure. A bare 10-digit number gets the default country code (91,
 * matching the product's target market) so the backend receives one canonical form.
 */
function normalizePhone(raw) {
    const digits = String(raw ?? '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length === 10) return `91${digits}`;
    if (digits.length >= 11 && digits.length <= 15) return digits;
    return '';
}

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
}

/**
 * Build a CSS url() token that a quote, backslash or newline inside the value
 * cannot break out of.
 */
function bgUrl(url) {
    const raw = String(url ?? '');
    // U+2028/U+2029 break url("…") in some engines; cap absurd lengths so a rogue
    // URL can't bloat the CSS custom property.
    if (raw.length > 2048) return 'none';
    const safe = raw.replace(/[\\"\r\n\u2028\u2029]/g, ch => `\\${ch}`);
    return `url("${safe}")`;
}

// ───────────────────────────── Theme & UI helpers ─────────────────────────────

function prefersReducedMotion() {
    return !!(motionQuery && motionQuery.matches);
}

function haptic(pattern) {
    try {
        if (typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
    } catch { /* unsupported */ }
}

function dismissLoader() {
    document.documentElement.dataset.ready = '1';
    const loader = document.getElementById('app-loader');
    if (!loader || loader.classList.contains('app-loader--done')) return;
    loader.classList.add('app-loader--done');
    window.setTimeout(() => {
        if (loader.isConnected) loader.remove();
    }, 700);
}

/**
 * Move keyboard / screen-reader focus to a newly shown screen's heading so the
 * change of context is announced and the next Tab lands inside the new screen.
 */
function focusScreen(screenId) {
    const screen = document.getElementById(screenId);
    if (!screen || screen.hidden) return;
    const heading = screen.querySelector('h1, h2');
    if (!heading) return;
    heading.setAttribute('tabindex', '-1');
    try {
        heading.focus({ preventScroll: true });
    } catch {
        heading.focus();
    }
}

/** Update the visible label of a button without wiping its icon/spinner markup. */
function setBtnLabel(btn, text) {
    if (!btn) return;
    const label = btn.querySelector('.btn-label');
    if (label) label.textContent = text;
    else btn.textContent = text;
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

function setArtLogo(url) {
    const raw = String(url ?? '').trim();
    document.querySelectorAll('[data-art-logo]').forEach(el => {
        if (raw) {
            el.style.backgroundImage = bgUrl(raw);
            el.classList.add('art-mark--img');
        } else {
            el.style.removeProperty('background-image');
            el.classList.remove('art-mark--img');
        }
    });
}

function applyBrandTheme(b) {
    const name = String(b?.name || '').trim() || 'Your Restaurant';
    document.title = `${name} — Loyalty Card`;
    document.querySelectorAll('[data-art-name]').forEach(el => {
        el.textContent = name;
    });
    setArtLogo(b?.logo_url);
    setLogo(document.getElementById('onboarding-logo'), b?.logo_url);
    setLogo(document.getElementById('login-logo'), b?.logo_url);
    setLogo(document.getElementById('card-logo'), b?.logo_url);
    if (b?.accent_color) applyBrandColor(b.accent_color);
    else resetBrandColor();
    return name;
}

function parseCssColor(computed) {
    if (!computed) return null;
    const rgb = computed.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    if (rgb) return { r: Math.round(+rgb[1]), g: Math.round(+rgb[2]), b: Math.round(+rgb[3]) };
    const srgb = computed.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
    if (srgb) {
        return {
            r: Math.round(+srgb[1] * 255),
            g: Math.round(+srgb[2] * 255),
            b: Math.round(+srgb[3] * 255),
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

const BRAND_VARS = [
    '--brand', '--brand-rgb', '--brand-deep', '--brand-ink', '--brand-ink-rgb',
    '--brand-ink-soft', '--brand-line', '--gold-bright',
];

/**
 * Clear an accent palette applied earlier (e.g. when switching from a business
 * that has an accent_color to one that uses the stylesheet default).
 */
function resetBrandColor() {
    const root = document.documentElement.style;
    BRAND_VARS.forEach(name => root.removeProperty(name));
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', '#0F2A21');
}

/**
 * Apply a business accent colour and derive a complete, contrast-safe palette.
 * Invalid or exotic values are ignored so a bad payload can never break the theme.
 */
function applyBrandColor(value) {
    const raw = String(value ?? '').trim();
    if (!raw || raw.length > 64) return;
    if (/[;{}]|var\s*\(/i.test(raw)) return;
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && !CSS.supports('color', raw)) return;

    const probe = document.createElement('span');
    probe.style.position = 'absolute';
    probe.style.visibility = 'hidden';
    probe.style.pointerEvents = 'none';
    probe.style.color = raw;
    document.body.appendChild(probe);
    const computed = window.getComputedStyle(probe).color;
    probe.remove();

    const rgb = parseCssColor(computed);
    if (!rgb) return;

    const toLinear = v => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const luminance = 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
    // 0.2 is the crossover where dark ink and ivory ink give the best worst-case contrast.
    const useLightInk = luminance < 0.2; // dark brand surface → ivory text
    const deep = mixWithBlack(rgb, 0.55);

    const root = document.documentElement.style;
    root.setProperty('--brand', raw);
    root.setProperty('--brand-rgb', `${rgb.r}, ${rgb.g}, ${rgb.b}`);
    root.setProperty('--brand-deep', deep);
    root.setProperty('--brand-ink', useLightInk ? '#F7F2E8' : '#10231C');
    root.setProperty('--brand-ink-rgb', useLightInk ? '247, 242, 232' : '16, 35, 28');
    root.setProperty('--brand-ink-soft', useLightInk ? 'rgba(247, 242, 232, 0.78)' : 'rgba(16, 35, 28, 0.82)');
    root.setProperty('--brand-line', useLightInk ? 'rgba(247, 242, 232, 0.14)' : 'rgba(16, 35, 28, 0.12)');
    // Metal highlight used for small labels / ornaments on the brand surface: light gold
    // on dark brands, deep bronze on light brands (so "gold" text never washes out).
    root.setProperty('--gold-bright', useLightInk ? '#F1D9A7' : '#4F3A10');

    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', deep);
}

// ───────────────────────────── 3D tilt ─────────────────────────────

/**
 * Pointer-driven 3D tilt for the showcase card and loyalty card. Only binds on
 * fine-pointer devices and never writes transforms when reduced motion is on.
 */
function initTilt() {
    const finePointer = window.matchMedia
        ? window.matchMedia('(hover: hover) and (pointer: fine)')
        : null;
    if (finePointer && !finePointer.matches) return;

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

    const cardScene = document.getElementById('card-scene');
    const card = document.getElementById('loyalty-card');
    if (cardScene && card) {
        bind(cardScene, card, { rx: 6, ry: 8, baseRx: 0, baseRy: 0, sheen: true });
    }

    document.querySelectorAll('[data-tilt]').forEach(target => {
        const scene = target.closest('.art-stage');
        if (scene) bind(scene, target, { rx: 6, ry: 10, baseRx: 4, baseRy: -12 });
    });
}

// ───────────────────────────── Go ─────────────────────────────

function showFatalError(message) {
    const text = message || 'Something went wrong. Please refresh the page.';
    dismissLoader();
    let shown = false;

    // If the failure happened before any screen was revealed, reveal one — otherwise
    // the user is staring at an empty page with only a console error.
    const screens = ['screen-onboarding', 'screen-login', 'screen-card']
        .map(id => document.getElementById(id))
        .filter(Boolean);
    if (screens.length && screens.every(el => el.hidden)) {
        screens[0].hidden = false;
    }

    // Only fill the error slot belonging to the screen the user can actually see.
    // Filling every error element leaves stale text behind hidden screens, which
    // reappears later when that screen is shown.
    const visible = screens.find(el => !el.hidden);
    const errorId = visible?.id === 'screen-login' ? 'login-form-error'
        : visible?.id === 'screen-onboarding' ? 'reg-error'
        : null;
    const el = errorId ? document.getElementById(errorId) : null;
    if (el) {
        el.textContent = text;
        el.hidden = false;
        shown = true;
    }

    const submit = document.getElementById('reg-submit');
    if (submit) {
        submit.disabled = true;
        submit.removeAttribute('aria-busy');
        setBtnLabel(submit, 'Join the programme');
    }

    const loginSubmit = document.getElementById('login-submit-btn');
    if (loginSubmit) {
        loginSubmit.disabled = true;
        loginSubmit.removeAttribute('aria-busy');
        const ctx = state.loginContext === 'referral' ? 'Join and open card' : 'Verify and open card';
        setBtnLabel(loginSubmit, ctx);
    }

    if (!shown) toast(text);
}

initTilt();

boot().catch(err => {
    console.error(err);
    showFatalError(err?.message || undefined);
});
