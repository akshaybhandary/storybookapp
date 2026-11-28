// Cloudflare Turnstile helper.
//
// The AI proxy functions verify a Turnstile token server-side, but only when
// TURNSTILE_SECRET_KEY is set on Netlify. This module mirrors that switch: with
// no VITE_TURNSTILE_SITE_KEY it does nothing, so the site keeps working before
// the widget is configured. Set both keys together and every generation call
// carries a fresh token.
//
// Tokens are single-use and expire after 300s, so a token is fetched per
// request (invisible widget, execute()) rather than once per session.

const SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY;
const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let scriptPromise = null;
let widgetId = null;
let widgetPromise = null;

export function isTurnstileEnabled() {
    return Boolean(SITE_KEY);
}

function loadScript() {
    if (scriptPromise) return scriptPromise;
    scriptPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = SCRIPT_SRC;
        script.async = true;
        script.defer = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Could not load the verification widget'));
        document.head.appendChild(script);
    });
    return scriptPromise;
}

async function ensureWidget() {
    if (widgetPromise) return widgetPromise;
    widgetPromise = (async () => {
        await loadScript();
        await new Promise((resolve) => window.turnstile.ready(resolve));
        if (widgetId !== null) return widgetId;
        const container = document.createElement('div');
        container.id = 'lumifables-turnstile';
        container.style.display = 'none';
        document.body.appendChild(container);
        widgetId = window.turnstile.render(container, {
            sitekey: SITE_KEY,
            size: 'invisible',
        });
        return widgetId;
    })();
    return widgetPromise;
}

// Resolves to a token, or null when Turnstile is not configured.
export async function getTurnstileToken() {
    if (!SITE_KEY) return null;
    const id = await ensureWidget();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Verification timed out')), 20000);
        window.turnstile.execute(id, {
            callback: (token) => { clearTimeout(timer); resolve(token); },
            'error-callback': () => { clearTimeout(timer); reject(new Error('Verification failed')); },
            'timeout-callback': () => { clearTimeout(timer); reject(new Error('Verification timed out')); },
        });
    });
}

// Header object to spread into a proxy request. Empty when Turnstile is off.
export async function turnstileHeaders() {
    if (!SITE_KEY) return {};
    try {
        const token = await getTurnstileToken();
        return token ? { 'x-turnstile-token': token } : {};
    } catch (error) {
        // Do not block generation on a widget failure: the server still applies
        // the origin check and the per-IP cap, and will reject if it requires
        // a token it did not get.
        console.warn('Turnstile token unavailable:', error.message);
        return {};
    }
}
