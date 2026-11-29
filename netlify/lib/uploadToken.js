// Short-lived, order-bound upload tokens for the book-files function.
//
// A book's print PDFs are built in the customer's browser and uploaded before
// checkout, so the upload endpoint cannot require a login. Instead the browser
// asks book-upload-token for a token first, and book-files refuses any write
// that does not carry one. The secret stays server-side; the token is bound to
// a single order reference and a 15-minute window, so one token cannot be used
// to overwrite another order's files and a leaked token dies quickly.
//
// The signing key is derived from FULFILMENT_SECRET (or UPLOAD_TOKEN_SECRET if
// set) with a "book-upload:" prefix, so the same secret is never used for both
// uploads and the download tokens in lulu-order.

import crypto from 'crypto';

export const UPLOAD_TOKEN_TTL_MS = 15 * 60 * 1000;

function signingKey() {
    const raw = process.env.UPLOAD_TOKEN_SECRET || process.env.FULFILMENT_SECRET;
    if (!raw) return null;
    return crypto.createHash('sha256').update(`book-upload:${raw}`).digest();
}

function sign(orderRef, expiry) {
    const key = signingKey();
    if (!key) return null;
    return crypto.createHmac('sha256', key).update(`${orderRef}:${expiry}`).digest('base64url');
}

export function uploadTokensConfigured() {
    return signingKey() !== null;
}

// Returns { token, expiresAt } or null when no secret is configured.
export function mintUploadToken(orderRef, now = Date.now()) {
    const expiry = now + UPLOAD_TOKEN_TTL_MS;
    const signature = sign(orderRef, expiry);
    if (!signature) return null;
    return { token: `${expiry}.${signature}`, expiresAt: new Date(expiry).toISOString() };
}

// Returns { ok: true } or { ok: false, error }. Signature is checked before the
// expiry so a tampered token is always reported as invalid, never as expired.
export function verifyUploadToken(orderRef, token, now = Date.now()) {
    if (!token || typeof token !== 'string') return { ok: false, error: 'Missing upload token' };

    const separator = token.indexOf('.');
    if (separator < 1) return { ok: false, error: 'Invalid upload token' };

    const expiry = Number(token.slice(0, separator));
    const provided = token.slice(separator + 1);
    if (!Number.isFinite(expiry) || !provided) return { ok: false, error: 'Invalid upload token' };

    const expected = sign(orderRef, expiry);
    if (!expected) return { ok: false, error: 'Uploads are not configured' };

    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { ok: false, error: 'Invalid upload token' };
    }
    if (now > expiry) return { ok: false, error: 'Upload token expired' };

    return { ok: true };
}
