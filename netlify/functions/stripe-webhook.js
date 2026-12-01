// Netlify Function — Stripe webhook receiver.
//
// Register this endpoint in Stripe → Developers → Webhooks:
//   URL:    https://lumifables.com/.netlify/functions/stripe-webhook
//   Events: checkout.session.completed
// Then set the endpoint's signing secret as STRIPE_WEBHOOK_SECRET below.
//
// Environment variables:
//   STRIPE_WEBHOOK_SECRET   whsec_... (from the webhook endpoint)
//   FULFILMENT_SECRET       shared secret used when calling lulu-order
//   LULU_CLIENT_ID          (optional — print dispatch only runs when set)
//   RESEND_API_KEY          (optional — sends the confirmation email)
//
// On checkout.session.completed we:
//   1. Verify the Stripe signature (HMAC-SHA256, no SDK needed)
//   2. Write an order record to Netlify Blobs — keyed by the session id, so
//      a Stripe retry is a no-op instead of a second print job
//   3. Email the customer their receipt (skipped until a sender is set)
//   4. For print tiers, hand the order to lulu-order and store the outcome
//
// Until STRIPE_WEBHOOK_SECRET is set the function returns 501, so it is
// safe to deploy at any time.

import crypto from 'crypto';
import { getStore, connectLambda } from '@netlify/blobs';
import { sendEmail } from '../lib/email.js';

const CORS_HEADERS = {
    'Content-Type': 'application/json'
};

// Verify a Stripe webhook signature against the raw request body.
// Header format: t=<timestamp>,v1=<signature>[,v1=<older-signature>...]
function verifySignature(rawBody, header, secret, toleranceSeconds = 300) {
    if (!header) return false;
    const parts = Object.fromEntries(
        header.split(',').map(kv => {
            const idx = kv.indexOf('=');
            return [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
        })
    );
    const timestamp = parts.t;
    const signature = parts.v1;
    if (!timestamp || !signature) return false;

    const age = Math.abs(Date.now() / 1000 - Number(timestamp));
    if (!Number.isFinite(age) || age > toleranceSeconds) return false;

    const expected = crypto
        .createHmac('sha256', secret)
        .update(`${timestamp}.${rawBody}`, 'utf8')
        .digest('hex');

    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function ordersStore(event) {
    try { connectLambda(event); } catch { /* context may already be set */ }
    return getStore('orders');
}

const TIER_LABEL = {
    digital: 'Digital edition (PDF + eBook)',
    softcover: 'Softcover book',
    hardcover: 'Hardcover book',
};

function money(cents, currency) {
    if (cents == null || !currency) return '';
    return `${(cents / 100).toFixed(2)} ${String(currency).toUpperCase()}`;
}

function receiptText(order) {
    const lines = [
        `Thank you for your order${order.customerName ? `, ${order.customerName}` : ''}!`,
        '',
        `${TIER_LABEL[order.tier] || order.tier}${order.amountTotal != null ? ` — ${money(order.amountTotal, order.currency)}` : ''}`,
        order.sessionId ? `Order reference: ${order.sessionId}` : '',
        '',
    ];
    if (order.tier === 'digital') {
        lines.push(
            'Your book is ready. Open LumiFables and go to My Library — your downloads are unlocked on the device you bought it with.',
            '',
            'If you are on a different device, open the same link from your confirmation and sign in to the book with this email.'
        );
    } else {
        lines.push(
            'We have sent your book to our print partner. It usually takes 7–14 business days to arrive.',
            '',
            'Printed books are made just for you, so they cannot be returned — but if anything is wrong with the printing, reply to this email and we will fix it.'
        );
    }
    lines.push('', '— LumiFables');
    return lines.filter(l => l !== undefined).join('\n');
}

export const handler = async (event) => {
    if (event.httpMethod !== 'POST') {
        return {
            statusCode: 405,
            headers: CORS_HEADERS,
            body: JSON.stringify({ error: 'Method not allowed' })
        };
    }

    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
        return {
            statusCode: 501,
            headers: CORS_HEADERS,
            body: JSON.stringify({
                error: 'not_configured',
                message: 'Webhook is not configured yet (STRIPE_WEBHOOK_SECRET missing).'
            })
        };
    }

    const rawBody = event.isBase64Encoded
        ? Buffer.from(event.body || '', 'base64').toString('utf8')
        : (event.body || '');

    if (!verifySignature(rawBody, event.headers['stripe-signature'], secret)) {
        console.error('Stripe webhook: signature verification FAILED');
        return {
            statusCode: 400,
            headers: CORS_HEADERS,
            body: JSON.stringify({ error: 'Invalid signature' })
        };
    }

    let stripeEvent;
    try {
        stripeEvent = JSON.parse(rawBody);
    } catch (e) {
        return {
            statusCode: 400,
            headers: CORS_HEADERS,
            body: JSON.stringify({ error: 'Invalid JSON body' })
        };
    }

    if (stripeEvent.type !== 'checkout.session.completed') {
        return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({ received: true, ignored: stripeEvent.type })
        };
    }

    const session = stripeEvent.data.object;
    const shipping = session.shipping_details || session.collected_information?.shipping_details || null;
    const order = {
        sessionId: session.id,
        paymentIntent: session.payment_intent,
        tier: session.metadata?.tier || 'unknown',
        region: session.metadata?.region || 'unknown',
        amountTotal: session.amount_total,
        currency: session.currency,
        email: session.customer_details?.email || null,
        customerName: session.customer_details?.name || shipping?.name || null,
        shippingAddress: shipping?.address || null,
        phone: session.customer_details?.phone || null,
        bookRef: session.metadata?.book_ref || null,
        paymentStatus: session.payment_status
    };

    const store = ordersStore(event);

    // Idempotency: Stripe retries on any non-2xx, and the same event can
    // arrive twice. The session id is the natural key — if a record already
    // exists, this event has been handled and dispatching again would print
    // a second book.
    let existing = null;
    try {
        existing = await store.get(`${order.sessionId}.json`, { type: 'json' });
    } catch (error) {
        console.error('order store read failed:', error.message);
    }

    if (existing && existing.dispatched) {
        console.log(`ORDER_DUPLICATE session=${order.sessionId}`);
        return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({ received: true, duplicate: true, sessionId: order.sessionId })
        };
    }

    const record = {
        ...order,
        receivedAt: existing?.receivedAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        dispatched: Boolean(existing?.dispatched),
        dispatch: existing?.dispatch || null,
        emailSent: existing?.emailSent || null,
    };

    // Keep a human-readable line in the logs as well — the store is the
    // system of record now, but logs survive a store outage.
    console.log('ORDER_RECEIVED ' + JSON.stringify(order));

    // Receipt. Best effort: a mail failure must not fail the webhook (Stripe
    // would retry, and the order is already paid and recorded).
    if (order.email) {
        const mail = await sendEmail({
            to: order.email,
            subject: order.tier === 'digital'
                ? 'Your LumiFables book is ready'
                : 'Your LumiFables order is confirmed',
            text: receiptText(order),
        });
        record.emailSent = mail.ok ? { at: new Date().toISOString(), id: mail.id } : { skipped: mail.skipped || mail.error };
    }

    // Print fulfilment hand-off.
    const isPrint = order.tier === 'softcover' || order.tier === 'hardcover';
    const hasLuluCreds = process.env.LULU_CLIENT_ID || process.env.lulu_client_id || process.env.lulu_client_id_prod;
    if (isPrint && hasLuluCreds && process.env.FULFILMENT_SECRET && process.env.URL) {
        try {
            const res = await fetch(`${process.env.URL}/.netlify/functions/lulu-order`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-fulfilment-secret': process.env.FULFILMENT_SECRET
                },
                body: JSON.stringify({
                    contactEmail: order.email,
                    tier: order.tier,
                    stripeSessionId: order.sessionId,
                    shippingAddress: order.shippingAddress,
                    shippingName: order.customerName,
                    phone: order.phone,
                    bookRef: order.bookRef
                }),
                signal: AbortSignal.timeout(60000)
            });
            const result = await res.json().catch(() => ({}));
            console.log(`LULU_DISPATCH session=${order.sessionId} status=${res.status} result=${JSON.stringify(result)}`);
            record.dispatch = { at: new Date().toISOString(), status: res.status, result };
            // Only a real job (or an explicit duplicate) counts as dispatched.
            record.dispatched = res.ok && Boolean(result.orderId || result.duplicate);
            if (!res.ok) {
                console.error(`ORDER_NOT_DISPATCHED session=${order.sessionId} status=${res.status} — needs manual handling`);
            }
        } catch (err) {
            // Never fail the webhook for a fulfilment error — Stripe would
            // retry and the record would be rewritten. The failure is loud,
            // and the record keeps dispatched=false so it can be retried.
            console.error(`LULU_DISPATCH_FAILED session=${order.sessionId}`, err);
            record.dispatch = { at: new Date().toISOString(), error: String(err.message || err).slice(0, 300) };
        }
    } else if (isPrint) {
        console.error(`ORDER_NOT_DISPATCHED session=${order.sessionId} — Lulu is not configured; handle manually`);
        record.dispatch = { at: new Date().toISOString(), error: 'lulu_not_configured' };
    }

    try {
        await store.setJSON(`${order.sessionId}.json`, record);
    } catch (error) {
        console.error('order store write failed:', error.message);
    }

    return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({ received: true, sessionId: order.sessionId, dispatched: record.dispatched })
    };
};
