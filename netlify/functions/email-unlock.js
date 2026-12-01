// Netlify Function — email gate unlock for the book viewer.
//
// The viewer shows the cover + first story pages free and asks for an email
// to read the rest. This endpoint records that email in Netlify Blobs
// (store "email-unlocks", one record per address) and confirms the unlock;
// the client remembers it in localStorage so the reader is only asked once
// per device.
//
// Deliberately NOT behind guardRequest: Turnstile (when configured later)
// guards the paid AI endpoints, and a tokenless email submit must not break
// when it is switched on. Protection here is the origin allowlist plus a
// per-IP daily cap — enough for a lead-capture form.

import { getStore, connectLambda } from '@netlify/blobs';
import { checkDailyCap, corsHeaders, isAllowedOrigin, requestOrigin } from '../lib/guard.js';

const DAILY_SUBMIT_CAP = 20;

function json(statusCode, obj, event) {
    return { statusCode, headers: corsHeaders(event), body: JSON.stringify(obj) };
}

export const handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: 204,
            headers: {
                ...corsHeaders(event),
                'Access-Control-Allow-Methods': 'POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type',
                'Access-Control-Max-Age': '86400',
            },
            body: '',
        };
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' }, event);

    const origin = requestOrigin(event);
    if (origin && !isAllowedOrigin(origin)) {
        return json(403, { error: 'Origin not allowed' }, event);
    }

    const limited = await checkDailyCap(event, 'email-unlock', DAILY_SUBMIT_CAP);
    if (!limited.ok) {
        return json(429, { error: 'Too many attempts today. Please try again tomorrow.' }, event);
    }

    let email, source;
    try {
        ({ email, source } = JSON.parse(event.body || '{}'));
    } catch {
        return json(400, { error: 'Invalid JSON body' }, event);
    }
    email = String(email || '').trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return json(422, { error: 'Please enter a valid email address' }, event);
    }
    // Only a known set of entry points is recorded — the field is a label,
    // not free text that could carry anything into the store.
    const SOURCES = new Set(['viewer-gate', 'waitlist', 'hero']);
    const tag = SOURCES.has(source) ? source : 'viewer-gate';

    try {
        try { connectLambda(event); } catch { /* context may already be set */ }
        const store = getStore('email-unlocks');
        const existing = await store.get(email, { type: 'json' }).catch(() => null);
        if (!existing) {
            await store.setJSON(email, { email, at: new Date().toISOString(), source: tag });
        } else if (existing.source !== tag && tag === 'waitlist') {
            // Keep the first source, but note that this address also joined
            // the list — that is the one that carries a discount promise.
            await store.setJSON(email, { ...existing, alsoWaitlist: true });
        }
    } catch (error) {
        // A storage hiccup must not lock a reader out of a book they made.
        console.error('email-unlock store failed:', error.message);
    }

    return json(200, { ok: true }, event);
};
