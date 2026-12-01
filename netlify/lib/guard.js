// Shared request guard for the AI proxy functions.
//
// These endpoints spend real money on provider keys, so every entry point runs
// the same checks before it touches a provider:
//
//   1. Origin allowlist. Stops other websites from driving our keys from a
//      visitor's browser. This is NOT authentication — a non-browser client
//      can spoof Origin — so it is only the first, cheapest layer.
//   2. Cloudflare Turnstile, verified server-side. Active only when
//      TURNSTILE_SECRET_KEY is set, so deploying this before the widget exists
//      cannot break generation.
//   3. A per-IP daily call cap in Netlify Blobs. Fails open when Blobs is
//      unavailable: a soft cost guard must never take the product down. The
//      backstop for a determined attacker is a hard spend limit set in the
//      NanoGPT dashboard.
//
// Model and endpoint allowlists live next to each handler, since they differ
// per provider.

import { getStore, connectLambda } from '@netlify/blobs';

const ALLOWED_ORIGINS = new Set([
    'https://lumifables.com',
    'https://www.lumifables.com',
    'http://localhost:5173',   // vite dev
    'http://localhost:8888',   // netlify dev
    'http://127.0.0.1:5173',
    'http://127.0.0.1:8888',
]);

// A full 24-page book is 25 image calls. 300/day per IP leaves room for
// retries, regenerations and several books in a sitting (e.g. a household
// behind one NAT address), while keeping worst-case image spend per IP
// near $11/day; the global cap below bounds the site-wide total.
export const DEFAULT_IMAGE_DAILY_CAP = 300;
export const DEFAULT_CHAT_DAILY_CAP = 120;

// A single IP cap does not bound an attacker with many IPs. This is the
// site-wide ceiling for image generations per day (~$43 of Seedream at
// $0.036/image). Blobs writes can race, so it is approximate — it exists to
// turn an unbounded bill into a bad afternoon, not to be exact.
export const GLOBAL_IMAGE_DAILY_CAP = 1200;

const LIMITS_STORE = 'generation-limits';

function header(event, name) {
    const headers = event.headers || {};
    return headers[name] || headers[name.toLowerCase()] || headers[name.toUpperCase()] || '';
}

export function requestOrigin(event) {
    return header(event, 'origin');
}

export function isAllowedOrigin(origin) {
    return ALLOWED_ORIGINS.has(origin);
}

export function corsHeaders(event) {
    const origin = requestOrigin(event);
    const headers = {
        'Content-Type': 'application/json',
        'Vary': 'Origin',
    };
    if (isAllowedOrigin(origin)) headers['Access-Control-Allow-Origin'] = origin;
    return headers;
}

export function json(statusCode, payload, event, extraHeaders = {}) {
    return {
        statusCode,
        headers: { ...corsHeaders(event), ...extraHeaders },
        body: JSON.stringify(payload),
    };
}

export function preflight(event) {
    return {
        statusCode: 204,
        headers: {
            ...corsHeaders(event),
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, x-turnstile-token',
            'Access-Control-Max-Age': '86400',
        },
        body: '',
    };
}

// Verify a Turnstile token. Returns { ok: true } when the check is disabled or
// passes, and { ok: false, error } when it fails.
export async function verifyTurnstile(event) {
    const secret = process.env.TURNSTILE_SECRET_KEY;
    if (!secret) return { ok: true, skipped: true };

    const token = header(event, 'x-turnstile-token');
    if (!token) return { ok: false, error: 'Verification required' };

    try {
        const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                secret,
                response: token,
                remoteip: clientIp(event) || '',
            }).toString(),
        });
        const outcome = await res.json();
        if (!outcome.success) return { ok: false, error: 'Verification failed' };
        return { ok: true };
    } catch (error) {
        // Cloudflare unreachable — treat as a failure rather than letting an
        // unverified request through, since this path costs money.
        console.error('turnstile verify error:', error.message);
        return { ok: false, error: 'Verification unavailable' };
    }
}

function clientIp(event) {
    const ip = header(event, 'x-nf-client-connection-ip')
        || header(event, 'client-ip')
        || (header(event, 'x-forwarded-for').split(',')[0] || '').trim();
    return ip || '';
}

function limitsStore(event) {
    try { connectLambda(event); } catch { /* auto-config may still apply */ }
    try {
        return getStore(LIMITS_STORE);
    } catch (error) {
        console.error('rate limit store unavailable:', error.message);
        return null;
    }
}

// Count this call against the caller's daily bucket. Returns
// { ok: true, count, cap } or { ok: false, count, cap }.
export async function checkDailyCap(event, bucket, cap) {
    const ip = clientIp(event);
    // No IP means no meaningful bucket — do not lump every caller together.
    if (!ip) return { ok: true, skipped: 'no-client-ip' };

    const store = limitsStore(event);
    if (!store) return { ok: true, skipped: 'store-unavailable' };

    const day = new Date().toISOString().slice(0, 10);
    const key = `${bucket}:${day}:${ip}`;

    try {
        const current = Number(await store.get(key)) || 0;
        if (current >= cap) return { ok: false, count: current, cap };
        await store.set(key, String(current + 1));
        return { ok: true, count: current + 1, cap };
    } catch (error) {
        console.error('rate limit read/write failed:', error.message);
        return { ok: true, skipped: 'store-error' };
    }
}

// Site-wide counter for the day. Same fail-open contract as the per-IP cap.
export async function checkGlobalCap(event, bucket, cap) {
    const store = limitsStore(event);
    if (!store) return { ok: true, skipped: 'store-unavailable' };

    const day = new Date().toISOString().slice(0, 10);
    const key = `${bucket}:${day}:global`;

    try {
        const current = Number(await store.get(key)) || 0;
        if (current >= cap) return { ok: false, count: current, cap };
        await store.set(key, String(current + 1));
        return { ok: true, count: current + 1, cap };
    } catch (error) {
        console.error('global cap read/write failed:', error.message);
        return { ok: true, skipped: 'store-error' };
    }
}

// One call that runs the origin check, Turnstile and the daily cap. Returns a
// ready-to-return response when the request should be refused, otherwise null.
export async function guardRequest(event, { bucket, cap, globalCap }) {
    const origin = requestOrigin(event);
    if (origin && !isAllowedOrigin(origin)) {
        return json(403, { error: 'Origin not allowed' }, event);
    }

    const turnstile = await verifyTurnstile(event);
    if (!turnstile.ok) {
        return json(403, { error: turnstile.error }, event);
    }

    const limited = await checkDailyCap(event, bucket, cap);
    if (!limited.ok) {
        return json(429, {
            error: 'Daily generation limit reached. Try again tomorrow.',
            limit: limited.cap,
        }, event);
    }

    if (globalCap) {
        const global = await checkGlobalCap(event, bucket, globalCap);
        if (!global.ok) {
            console.error(`GLOBAL_CAP_HIT bucket=${bucket} count=${global.count}`);
            return json(429, {
                error: 'We are at capacity for today. Please try again tomorrow.',
            }, event);
        }
    }

    return null;
}
