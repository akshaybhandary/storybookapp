// Server-side book copy + purchase state.
//
// A finished book normally lives only in localStorage, which is why a Stripe
// redirect used to lose it and why a 25-page book (several MB of base64
// images) often failed to save at all. This module keeps a compressed copy
// in Netlify Blobs and remembers which server book reference each local
// story belongs to, so the paid state survives a redirect.

const BOOKS_URL = '/.netlify/functions/book-save';
const TOKEN_URL = '/.netlify/functions/book-upload-token';
const VERIFY_URL = '/.netlify/functions/verify-purchase';

// Reading copy: 1024px / q0.8 keeps a 25-page book near 3 MB — small enough
// to save to localStorage and to send in a handful of chunks, still sharp
// on screen and in the digital PDF.
const SAVE_MAX_DIM = 1024;
const SAVE_QUALITY = 0.8;
const PAGES_PER_CHUNK = 6;

function readJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

function writeJson(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch { /* private mode / full — the server copy still exists */ }
}

// story.id → server book reference (the id the server minted at checkout).
export function getBookRef(storyId) {
    const map = readJson('lumifables:book-refs', {});
    return map[storyId] || null;
}

export function setBookRef(storyId, bookRef) {
    if (!storyId || !bookRef) return;
    const map = readJson('lumifables:book-refs', {});
    map[storyId] = bookRef;
    writeJson('lumifables:book-refs', map);
}

// Paid digital editions, keyed by server book reference.
export function markPaid(bookRef, detail) {
    if (!bookRef) return;
    const paid = readJson('lumifables:paid-digital', {});
    paid[bookRef] = detail?.paidAt || new Date().toISOString();
    writeJson('lumifables:paid-digital', paid);
}

export function isPaid(bookRef) {
    if (!bookRef) return false;
    return Boolean(readJson('lumifables:paid-digital', {})[bookRef]);
}

// Paid state for a story: prefer the server reference, fall back to the
// story id for books bought before the reference existed.
export function isStoryPaid(story) {
    if (!story) return false;
    const ref = story.bookRef || getBookRef(story.id);
    return isPaid(ref) || isPaid(story.id);
}

function dataUrlToJpeg(src, maxDim, quality) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.onerror = () => reject(new Error('Could not read an illustration'));
        img.src = src;
    });
}

// Mint the order reference + short-lived upload token that authorises both
// the print PDFs and the saved book copy.
export async function mintBookRef(turnstileHeaders) {
    const headers = { 'Content-Type': 'application/json', ...(turnstileHeaders || {}) };
    const res = await fetch(TOKEN_URL, { method: 'POST', headers, body: '{}' });
    const data = await res.json().catch(() => ({}));
    if (res.status === 501) {
        const err = new Error(data.message || 'Saving is coming soon.');
        err.notConfigured = true;
        throw err;
    }
    if (!res.ok || !data.orderRef || !data.token) {
        throw new Error(data.error || 'Could not save your book. Please try again.');
    }
    return data; // { orderRef, token, expiresAt }
}

// Upload the book in chunks. Returns the book reference.
export async function saveBookToServer(story, { bookId, token, onProgress } = {}) {
    const pages = [];
    for (const page of story.pages || []) {
        if (!page.image) continue;
        onProgress?.(pages.length, (story.pages || []).length);
        pages.push({
            pageNumber: page.pageNumber,
            text: page.text || '',
            isCover: Boolean(page.isCover),
            image: await dataUrlToJpeg(page.image, SAVE_MAX_DIM, SAVE_QUALITY),
        });
    }
    if (pages.length === 0) throw new Error('This book has no illustrations to save yet.');

    const chunkCount = Math.ceil(pages.length / PAGES_PER_CHUNK);
    // The full meta goes with every chunk: the store can miss a read for a
    // moment after a write, so the server must not depend on reading the
    // previous chunk's meta to keep the title.
    const meta = { title: story.title, childName: story.childName, pageCount: pages.length };
    for (let i = 0; i < chunkCount; i++) {
        const chunk = pages.slice(i * PAGES_PER_CHUNK, (i + 1) * PAGES_PER_CHUNK);
        const res = await fetch(BOOKS_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-upload-token': token },
            body: JSON.stringify({ bookId, chunkIndex: i, chunkCount, pages: chunk, meta }),
        });
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.error || 'Could not save your book. Please try again.');
        }
    }
    return { bookId, pageCount: pages.length };
}

// A book is written in chunks moments before the redirect, so the very first
// read can land inside the store's short read-after-write window. Retry
// rather than telling a paying customer their book is gone.
export async function loadBookFromServer(bookId, { attempts = 6 } = {}) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            const res = await fetch(`${BOOKS_URL}?id=${encodeURIComponent(bookId)}`);
            if (res.status === 410) {
                const err = new Error('This saved copy has expired.');
                err.expired = true;
                throw err;
            }
            if (res.status === 404 || res.status === 409) {
                lastError = new Error(res.status === 409 ? 'This book is still being saved.' : 'Could not find this book.');
                lastError.retryable = true;
                await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
                continue;
            }
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Could not load this book.');
            return data; // { meta, pages }
        } catch (err) {
            if (err.expired) throw err;
            lastError = err;
            await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
        }
    }
    throw lastError || new Error('Could not load this book.');
}

// Ask Stripe (via our function) whether a checkout session was really paid.
export async function verifyPurchase(sessionId) {
    const res = await fetch(VERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not verify the payment.');
    return data;
}

// Server-side paid check for a book reference (works on any device).
export async function fetchPaidStatus(bookId) {
    try {
        const res = await fetch(`${VERIFY_URL}?book=${encodeURIComponent(bookId)}`);
        const data = await res.json().catch(() => ({}));
        return Boolean(data.paid);
    } catch {
        return false;
    }
}
