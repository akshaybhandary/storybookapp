// Netlify Function — print-file staging for Lulu fulfilment.
//
// A printed book's interior + cover PDFs are built in the customer's
// browser (the book lives there), but Lulu needs public URLs to download
// them from. This function is the bridge:
//
//   POST { orderRef, part: 'interior' | 'cover' | 'meta', dataBase64 }
//        header x-upload-token: <token from book-upload-token>
//     → stores the PDF in Netlify Blobs (store "book-files")
//   GET  ?ref=<orderRef>&part=<part>&token=<hmac>
//     → serves the PDF to Lulu. The token is HMAC-SHA256(FULFILMENT_SECRET,
//       "<ref>/<part>") — minted by lulu-order when it creates the job, so
//       the URLs are unguessable but never expire (Lulu may fetch them
//       hours after the order, during normalization).
//
// Uploads are capped by the platform request limit (~6 MB), so the client
// builds print PDFs with compressed images (a full 24-page-story book
// lands ~3.7 MB at 1120px/q0.76 — see toPrintJpeg in StoryViewer).
//
// Writes are authenticated because an order reference alone is not a secret:
// anyone who saw one could replace a paying customer's files with arbitrary
// content. book-upload-token mints a short-lived token bound to that one
// order, and a completed order (status.ok, i.e. Lulu has the job) accepts no
// further writes at all.

import crypto from 'crypto';
import { getStore, connectLambda } from '@netlify/blobs';
import { corsHeaders, isAllowedOrigin, requestOrigin } from '../lib/guard.js';
import { verifyUploadToken } from '../lib/uploadToken.js';

// interior + cover + meta, with one retry each.
const MAX_UPLOADS_PER_ORDER = 6;

const ORDER_REF_RE = /^[A-Za-z0-9-]{8,64}$/;

function json(statusCode, obj, event) {
    return { statusCode, headers: corsHeaders(event), body: JSON.stringify(obj) };
}

function preflight(event) {
    return {
        statusCode: 204,
        headers: {
            ...corsHeaders(event),
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, x-upload-token',
            'Access-Control-Max-Age': '86400',
        },
        body: '',
    };
}

function uploadTokenFrom(event) {
    const headers = event.headers || {};
    return headers['x-upload-token'] || headers['X-Upload-Token'] || '';
}

function fileToken(ref, part) {
    const secret = process.env.FULFILMENT_SECRET;
    if (!secret) return null;
    return crypto.createHmac('sha256', secret).update(`${ref}/${part}`).digest('hex');
}

async function handleUpload(event) {
    const origin = requestOrigin(event);
    if (origin && !isAllowedOrigin(origin)) {
        return json(403, { error: 'Origin not allowed' }, event);
    }

    let orderRef, part, dataBase64;
    try {
        ({ orderRef, part, dataBase64 } = JSON.parse(event.body || '{}'));
    } catch {
        return json(400, { error: 'Invalid JSON body' }, event);
    }
    if (!ORDER_REF_RE.test(orderRef || '')) return json(400, { error: 'Invalid orderRef' }, event);
    if (part !== 'interior' && part !== 'cover' && part !== 'meta') {
        return json(400, { error: 'Invalid part' }, event);
    }
    if (!dataBase64 || typeof dataBase64 !== 'string') {
        return json(400, { error: 'Missing dataBase64' }, event);
    }

    const token = verifyUploadToken(orderRef, uploadTokenFrom(event));
    if (!token.ok) return json(403, { error: token.error }, event);

    const store = getStore('book-files');

    // Once lulu-order has recorded a job, the order is paid and dispatched —
    // its files are frozen.
    const status = await store.get(`${orderRef}/status`, { type: 'json' }).catch(() => null);
    if (status && status.ok === true) {
        return json(409, { error: 'This order has already been placed' }, event);
    }

    const uploads = Number(await store.get(`uploads/${orderRef}`).catch(() => 0)) || 0;
    if (uploads >= MAX_UPLOADS_PER_ORDER) {
        return json(429, { error: 'Too many uploads for this order' }, event);
    }

    const bytes = Buffer.from(dataBase64, 'base64');
    if (part === 'meta') {
        // Small JSON (the interior page count) that lulu-order reads
        // back from the store when it builds the print job.
        if (bytes.length < 2 || bytes.length > 4096) return json(400, { error: 'Invalid meta' }, event);
    } else if (bytes.length < 1000) {
        return json(400, { error: 'File too small to be a PDF' }, event);
    }

    await store.set(`${orderRef}/${part}`, bytes);
    await store.set(`uploads/${orderRef}`, String(uploads + 1)).catch(() => {});
    return json(200, { ok: true, size: bytes.length }, event);
}

async function handleRead(event) {
    const q = event.queryStringParameters || {};
    const { ref, part, token } = q;
    if (!ORDER_REF_RE.test(ref || '')) {
        return json(400, { error: 'Invalid ref' }, event);
    }

    const store = getStore('book-files');

    // Order status (Lulu job id + status, written by lulu-order) is
    // readable without a token — it carries nothing sensitive and the
    // order ref itself is an unguessable UUID.
    if (part === 'status') {
        const status = await store.get(`${ref}/status`, { type: 'json' }).catch(() => null);
        if (!status) return json(404, { error: 'No status yet' }, event);
        return json(200, status, event);
    }
    if (part !== 'interior' && part !== 'cover') {
        return json(400, { error: 'Invalid part' }, event);
    }
    const expected = fileToken(ref, part);
    if (!expected) return json(501, { error: 'not_configured' }, event);
    if (!token || token !== expected) return json(403, { error: 'Forbidden' }, event);
    const data = await store.get(`${ref}/${part}`, { type: 'arrayBuffer' });
    if (!data) return json(404, { error: 'Not found' }, event);
    return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/pdf' },
        body: Buffer.from(data).toString('base64'),
        isBase64Encoded: true
    };
}

export const handler = async (event) => {
    try { connectLambda(event); } catch { /* context may already be set */ }

    if (event.httpMethod === 'OPTIONS') return preflight(event);
    if (event.httpMethod === 'POST') return handleUpload(event);
    if (event.httpMethod === 'GET') return handleRead(event);
    return json(405, { error: 'Method not allowed' }, event);
};
