// Netlify Function — server-side copy of a finished book.
//
// The book is generated in the browser and normally lives only in
// localStorage, which is why a Stripe redirect used to lose it (and why a
// 25-page book, at several MB of base64 images, often failed to save at
// all). This function stores a compressed reading copy in Netlify Blobs so
// the book survives the redirect and can be reopened on any device.
//
//   POST { bookId, chunkIndex, chunkCount, pages: [...], meta }
//        header x-upload-token: <token from book-upload-token>
//     → writes one chunk. Chunks keep each request well under the platform
//       request cap; the book is marked complete when the last one lands.
//   GET  ?id=<bookId>            → { meta, pages } once complete
//   GET  ?id=<bookId>&meta=1     → { meta } only
//
// The book id is the order reference minted by book-upload-token, so the
// same short-lived token authorises both the print PDFs and the book copy.
// Reads need only the id: it is an unguessable UUID and carries nothing
// more sensitive than the story the customer just made.
//
// Retention: 30 days. The copy exists to survive checkout and re-downloads;
// it is not a permanent library (localStorage is).

import { getStore, connectLambda } from '@netlify/blobs';
import { corsHeaders, isAllowedOrigin, requestOrigin } from '../lib/guard.js';
import { verifyUploadToken } from '../lib/uploadToken.js';

const BOOK_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_PAGES = 60;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;   // base64 body, under the ~6 MB cap
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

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

function store(event) {
    try { connectLambda(event); } catch { /* context may already be set */ }
    return getStore('books');
}

// Only the fields the viewer needs; drops anything else the client sends.
function cleanPage(p) {
    return {
        pageNumber: Number(p.pageNumber) || 0,
        text: typeof p.text === 'string' ? p.text.slice(0, 4000) : '',
        image: typeof p.image === 'string' && p.image.startsWith('data:image/') ? p.image : null,
        isCover: Boolean(p.isCover),
    };
}

async function handleSave(event) {
    const origin = requestOrigin(event);
    if (origin && !isAllowedOrigin(origin)) {
        return json(403, { error: 'Origin not allowed' }, event);
    }

    if ((event.body || '').length > MAX_CHUNK_BYTES) {
        return json(413, { error: 'That part of the book is too large.' }, event);
    }

    let bookId, chunkIndex, chunkCount, pages, meta;
    try {
        ({ bookId, chunkIndex, chunkCount, pages, meta } = JSON.parse(event.body || '{}'));
    } catch {
        return json(400, { error: 'Invalid JSON body' }, event);
    }

    if (!BOOK_ID_RE.test(bookId || '')) return json(400, { error: 'Invalid bookId' }, event);

    const token = verifyUploadToken(bookId, uploadTokenFrom(event));
    if (!token.ok) return json(403, { error: token.error }, event);

    const total = Number(chunkCount);
    const index = Number(chunkIndex);
    if (!Number.isInteger(total) || total < 1 || total > 12) {
        return json(400, { error: 'Invalid chunkCount' }, event);
    }
    if (!Number.isInteger(index) || index < 0 || index >= total) {
        return json(400, { error: 'Invalid chunkIndex' }, event);
    }
    if (!Array.isArray(pages) || pages.length === 0 || pages.length > MAX_PAGES) {
        return json(400, { error: 'Invalid pages' }, event);
    }

    const cleaned = pages.map(cleanPage);
    if (cleaned.some(p => !p.image)) {
        return json(422, { error: 'Every saved page needs an illustration.' }, event);
    }

    const db = store(event);

    try {
        await db.setJSON(`${bookId}/chunk-${index}`, cleaned);

        // Do NOT merge from a previous read: Blobs reads can miss for a
        // moment after a write, so two chunks uploading back to back would
        // otherwise let the last one reset the title to the default. The
        // client sends the full meta with every chunk instead.
        const existing = await db.get(`${bookId}/meta`, { type: 'json' }).catch(() => null);
        const isLast = index === total - 1;
        await db.setJSON(`${bookId}/meta`, {
            title: String(meta?.title || existing?.title || 'My Storybook').slice(0, 200),
            childName: String(meta?.childName || existing?.childName || '').slice(0, 80),
            chunkCount: total,
            pageCount: Number(meta?.pageCount) || existing?.pageCount || null,
            savedAt: existing?.savedAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            // A late retry of an early chunk must not un-complete a book that
            // already finished uploading.
            complete: isLast || Boolean(existing?.complete && existing.chunkCount === total),
        });

        return json(200, { ok: true, chunkIndex: index }, event);
    } catch (error) {
        console.error('book-save failed:', error.message);
        return json(500, { error: 'Could not save the book. Please try again.' }, event);
    }
}

async function handleRead(event) {
    const q = event.queryStringParameters || {};
    const id = q.id || q.bookId;
    if (!BOOK_ID_RE.test(id || '')) return json(400, { error: 'Invalid id' }, event);

    const db = store(event);
    const meta = await db.get(`${id}/meta`, { type: 'json' }).catch(() => null);
    if (!meta) return json(404, { error: 'not_found' }, event);

    const savedAt = Date.parse(meta.savedAt || '');
    if (Number.isFinite(savedAt) && Date.now() - savedAt > RETENTION_MS) {
        return json(410, { error: 'expired', message: 'This saved copy has expired.' }, event);
    }

    if (q.meta === '1') return json(200, { meta }, event);

    if (!meta.complete) return json(409, { error: 'incomplete' }, event);

    try {
        const chunks = await Promise.all(
            Array.from({ length: meta.chunkCount }, (_, i) => db.get(`${id}/chunk-${i}`, { type: 'json' }))
        );
        if (chunks.some(c => !Array.isArray(c))) return json(409, { error: 'incomplete' }, event);
        const pages = chunks.flat().sort(
            (a, b) => Number(b.isCover) - Number(a.isCover) || a.pageNumber - b.pageNumber
        );
        return json(200, { meta, pages }, event);
    } catch (error) {
        console.error('book-save read failed:', error.message);
        return json(500, { error: 'Could not load the book.' }, event);
    }
}

export const handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') return preflight(event);
    if (event.httpMethod === 'POST') return handleSave(event);
    if (event.httpMethod === 'GET') return handleRead(event);
    return json(405, { error: 'Method not allowed' }, event);
};
