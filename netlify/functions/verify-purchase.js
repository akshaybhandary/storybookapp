// Netlify Function — server-side purchase verification.
//
// The viewer used to unlock downloads when the URL said ?checkout=success,
// which anyone could type. This checks the Stripe session itself and records
// the entitlement server-side:
//
//   POST { sessionId }   → asks Stripe. If the session is paid, records
//                          purchases/<bookRef> and returns the entitlement.
//   GET  ?book=<id>      → is this book paid for? (no Stripe call)
//
// The client uses POST when Stripe redirects back and GET when a book is
// reopened (possibly on another device), so the unlock no longer depends on
// anything the browser can forge.

import { getStore, connectLambda } from '@netlify/blobs';
import { checkDailyCap, corsHeaders, isAllowedOrigin, json, requestOrigin } from '../lib/guard.js';

const DAILY_VERIFY_CAP = 60;
const SESSION_RE = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;
const BOOK_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

function preflight(event) {
    return {
        statusCode: 204,
        headers: {
            ...corsHeaders(event),
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '86400',
        },
        body: '',
    };
}

function db(event) {
    try { connectLambda(event); } catch { /* context may already be set */ }
    return getStore('books');
}

async function handleVerify(event) {
    let sessionId;
    try {
        ({ sessionId } = JSON.parse(event.body || '{}'));
    } catch {
        return json(400, { error: 'Invalid JSON body' }, event);
    }
    if (!SESSION_RE.test(String(sessionId || ''))) {
        return json(400, { error: 'Invalid session id' }, event);
    }

    const secret = process.env.STRIPE_SECRET_KEY || process.env.stripe_secret_key;
    if (!secret) return json(501, { error: 'not_configured' }, event);

    const limited = await checkDailyCap(event, 'purchase-verify', DAILY_VERIFY_CAP);
    if (!limited.ok) return json(429, { error: 'Too many attempts. Please try again later.' }, event);

    let session;
    try {
        const res = await fetch(
            `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
            { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000) }
        );
        session = await res.json();
        if (!res.ok) {
            console.error('Stripe session lookup failed:', JSON.stringify(session).slice(0, 300));
            return json(502, { error: 'Could not verify the payment.' }, event);
        }
    } catch (error) {
        console.error('verify-purchase stripe error:', error.message);
        return json(502, { error: 'Could not verify the payment.' }, event);
    }

    if (session.payment_status !== 'paid') {
        return json(200, { ok: false, paid: false, paymentStatus: session.payment_status }, event);
    }

    const tier = session.metadata?.tier || 'unknown';
    const bookRef = session.metadata?.book_ref || null;
    const entitlement = {
        sessionId: session.id,
        tier,
        bookRef,
        email: session.customer_details?.email || null,
        amountTotal: session.amount_total ?? null,
        currency: session.currency || null,
        paidAt: new Date().toISOString(),
    };

    // Record the entitlement so a reopened book (and the webhook) can see it.
    if (bookRef && BOOK_ID_RE.test(bookRef)) {
        try {
            const store = db(event);
            const existing = await store.get(`purchases/${bookRef}`, { type: 'json' }).catch(() => null);
            await store.setJSON(`purchases/${bookRef}`, { ...entitlement, firstVerifiedAt: existing?.firstVerifiedAt || entitlement.paidAt });
        } catch (error) {
            // The payment is real either way; only the convenience record failed.
            console.error('purchase record failed:', error.message);
        }
    }

    return json(200, { ok: true, paid: true, ...entitlement }, event);
}

async function handleStatus(event) {
    const q = event.queryStringParameters || {};
    const book = q.book || q.id;
    if (!BOOK_ID_RE.test(book || '')) return json(400, { error: 'Invalid book' }, event);

    try {
        const record = await db(event).get(`purchases/${book}`, { type: 'json' });
        if (!record) return json(200, { paid: false }, event);
        return json(200, {
            paid: true,
            tier: record.tier || null,
            paidAt: record.paidAt || null,
        }, event);
    } catch (error) {
        console.error('purchase status read failed:', error.message);
        // Fail closed: an unverifiable entitlement must not unlock downloads.
        return json(200, { paid: false, unknown: true }, event);
    }
}

export const handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') return preflight(event);

    const origin = requestOrigin(event);
    if (origin && !isAllowedOrigin(origin)) {
        return json(403, { error: 'Origin not allowed' }, event);
    }

    if (event.httpMethod === 'POST') return handleVerify(event);
    if (event.httpMethod === 'GET') return handleStatus(event);
    return json(405, { error: 'Method not allowed' }, event);
};
