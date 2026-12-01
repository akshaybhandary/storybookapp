// Netlify Function — Lulu Print API order placement.
//
// Called ONLY by the Stripe webhook after a verified payment for a print
// tier. Default-closed: the caller must send the FULFILMENT_SECRET as the
// x-fulfilment-secret header, because this endpoint spends money.
//
// Flow:
//   1. OAuth (client_credentials) against the Lulu API
//   2. Cost calculation for the exact job — validates the SKU, the address
//      and the shipping level before anything is committed
//   3. Create the print job pointing at the book's PDF URLs (book-files
//      function, HMAC-token guarded; the client uploaded the PDFs before
//      checkout and passed the reference through Stripe metadata)
//
// Environment variables:
//   LULU_CLIENT_ID / LULU_CLIENT_SECRET   Lulu API credentials (the
//       lowercase spellings lulu_client_id / lulu_client_secret also work)
//   LULU_API_BASE        default https://api.sandbox.lulu.com
//                        (live: https://api.lulu.com)
//   LULU_PACKAGE_HARDCOVER / LULU_PACKAGE_SOFTCOVER   pod_package_id SKUs
//   LULU_SHIPPING_LEVEL  default MAIL
//   LULU_PRODUCTION_DELAY_MIN  default 60 (cancel window before printing)
//   FULFILMENT_SECRET    required shared secret (see above)
//   URL                  the site's own URL (Netlify provides it)

const crypto = require('crypto');
const { getStore, connectLambda } = require('@netlify/blobs');

// Record the outcome where it can be read back: book-files serves
// part=status for an order ref (job id + status only — nothing sensitive).
async function recordStatus(event, ref, data) {
    try {
        try { connectLambda(event); } catch { /* already connected */ }
        const store = getStore('book-files');
        await store.setJSON(`${ref}/status`, { ...data, updatedAt: new Date().toISOString() });
    } catch (err) {
        console.error('status record failed:', err);
    }
}

// The client uploads the interior's real page count as meta alongside the
// PDFs (a full-length story runs past the tier minimum). Fall back to the
// tier minimum when no meta was stored.
async function readPageCount(event, ref, tier) {
    try {
        try { connectLambda(event); } catch { /* already connected */ }
        const store = getStore('book-files');
        const meta = await store.get(`${ref}/meta`, { type: 'json' });
        const n = Number(meta?.pageCount);
        if (Number.isFinite(n) && n >= 24 && n <= 400) return Math.round(n);
    } catch { /* fall through to the tier default */ }
    return PAGE_COUNTS[tier];
}

const CORS_HEADERS = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
};

function json(statusCode, obj) {
    return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(obj) };
}

// 8.5x8.5in: hardcover = Premium Color, 80# coated, casewrap, gloss;
// softcover = Standard Color, 60# uncoated, paperback, matte.
// Interior page counts must match what the client builds (StoryViewer):
// hardcover minimum is 24, paperback needs 32 for a printable spine.
const PACKAGES = {
    hardcover: process.env.LULU_PACKAGE_HARDCOVER || '0850X0850FCPRECW080CW444GXX',
    softcover: process.env.LULU_PACKAGE_SOFTCOVER || '0850X0850FCSTDPB060UW444MXX'
};
const PAGE_COUNTS = { hardcover: 24, softcover: 32 };

function fileUrl(siteBase, ref, part) {
    const token = crypto.createHmac('sha256', process.env.FULFILMENT_SECRET).update(`${ref}/${part}`).digest('hex');
    return `${siteBase}/.netlify/functions/book-files?ref=${encodeURIComponent(ref)}&part=${part}&token=${token}`;
}

function mapAddress(body) {
    const a = body.shippingAddress || {};
    const addr = {
        name: body.shippingName || 'Customer',
        street1: a.line1 || '',
        city: a.city || '',
        state_code: a.state || '',
        postcode: a.postal_code || '',
        country_code: a.country || ''
    };
    if (a.line2) addr.street2 = a.line2;
    if (body.phone) addr.phone_number = body.phone;
    return addr;
}

// Lulu credentials + API base. Production keys (lulu_client_id_prod /
// lulu_client_secret_prod) win when present and imply the production
// API; otherwise the sandbox keys are used. LULU_API_BASE overrides.
function resolveLulu() {
    const prodId = process.env.lulu_client_id_prod;
    const prodKey = process.env.lulu_client_secret_prod;
    const upperKey = process.env.LULU_CLIENT_SECRET;
    if (prodId && prodKey) {
        return { clientId: prodId, clientSecret: prodKey, base: process.env.LULU_API_BASE || 'https://api.lulu.com' };
    }
    return {
        clientId: process.env.LULU_CLIENT_ID || process.env.lulu_client_id,
        clientSecret: upperKey || process.env.lulu_client_secret,
        base: process.env.LULU_API_BASE || 'https://api.sandbox.lulu.com'
    };
}

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 204, headers: CORS_HEADERS, body: '' };
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });

    const fulfilmentSecret = process.env.FULFILMENT_SECRET;
    if (!fulfilmentSecret) return json(501, { error: 'not_configured', message: 'Print fulfilment is disabled.' });
    if (event.headers['x-fulfilment-secret'] !== fulfilmentSecret) return json(403, { error: 'Forbidden' });

    const lulu = resolveLulu();
    const clientId = lulu.clientId;
    const clientSecret = lulu.clientSecret;
    if (!clientId || !clientSecret) {
        return json(501, { error: 'not_configured', message: 'Lulu credentials are not set.' });
    }

    let body;
    try {
        body = JSON.parse(event.body || '{}');
    } catch {
        return json(400, { error: 'Invalid JSON body' });
    }

    // Read an existing print job + its status (diagnostics).
    if (body.jobStatusId) {
        try {
            const tokenRes = await fetch(`${lulu.base}/auth/realms/glasstree/protocol/openid-connect/token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    grant_type: 'client_credentials',
                    client_id: clientId,
                    client_secret: clientSecret
                }).toString(),
                signal: AbortSignal.timeout(20000)
            });
            const token = (await tokenRes.json().catch(() => ({})))?.access_token;
            if (!token) return json(502, { error: 'lulu_auth_failed' });
            const authHeaders = { Authorization: `Bearer ${token}` };
            const stRes = await fetch(`${lulu.base}/print-jobs/${encodeURIComponent(body.jobStatusId)}/status/`, { headers: authHeaders, signal: AbortSignal.timeout(20000) });
            const status = await stRes.json().catch(() => ({}));
            const jobRes = await fetch(`${lulu.base}/print-jobs/${encodeURIComponent(body.jobStatusId)}/`, { headers: authHeaders, signal: AbortSignal.timeout(20000) });
            const job = await jobRes.json().catch(() => ({}));
            return json(200, { ok: true, status, jobErrors: job.errors || job.error_messages || null, jobStatus: job.status || null });
        } catch (err) {
            return json(502, { error: 'status_failed', detail: String((err && err.message) || err).slice(0, 200) });
        }
    }

    // Cancel an existing print job (works while it is still inside its
    // production hold / before printing starts).
    if (body.cancelJobId) {
        try {
            const tokenRes = await fetch(`${lulu.base}/auth/realms/glasstree/protocol/openid-connect/token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    grant_type: 'client_credentials',
                    client_id: clientId,
                    client_secret: clientSecret
                }).toString(),
                signal: AbortSignal.timeout(20000)
            });
            const token = (await tokenRes.json().catch(() => ({})))?.access_token;
            if (!token) return json(502, { error: 'lulu_auth_failed' });
            const patchRes = await fetch(`${lulu.base}/print-jobs/${encodeURIComponent(body.cancelJobId)}/status/`, {
                method: 'PUT',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'CANCELED' }),
                signal: AbortSignal.timeout(20000)
            });
            const patched = await patchRes.json().catch(() => ({}));
            if (!patchRes.ok) {
                return json(502, { error: 'cancel_failed', detail: JSON.stringify(patched).slice(0, 300) });
            }
            if (body.bookRef) {
                await recordStatus(event, body.bookRef, { ok: false, stage: 'canceled', luluJobId: body.cancelJobId });
            }
            return json(200, { ok: true, canceled: body.cancelJobId, status: patched.status || null });
        } catch (err) {
            return json(502, { error: 'cancel_failed', detail: String((err && err.message) || err).slice(0, 200) });
        }
    }

    const tier = body.tier === 'softcover' ? 'softcover' : 'hardcover';
    const bookRef = body.bookRef;
    if (!bookRef) return json(422, { error: 'missing_book_ref', message: 'No book files were uploaded for this order.' });
    const pageCount = await readPageCount(event, bookRef, tier);
    if (!process.env.URL) return json(501, { error: 'not_configured', message: 'Site URL env missing.' });

    // Idempotency: a Stripe retry or a duplicate webhook must not buy a
    // second book. Every created job is recorded against the book ref, so an
    // existing successful record is the answer.
    try {
        try { connectLambda(event); } catch { /* already connected */ }
        const prior = await getStore('book-files').get(`${bookRef}/status`, { type: 'json' }).catch(() => null);
        if (prior && prior.ok === true && prior.luluJobId) {
            console.log(`LULU_DUPLICATE bookRef=${bookRef} job=${prior.luluJobId}`);
            return json(200, { orderId: prior.luluJobId, status: prior.status || null, duplicate: true });
        }
    } catch (err) {
        console.error('lulu idempotency check failed:', err);
    }

    const base = lulu.base;
    const shippingLevel = process.env.LULU_SHIPPING_LEVEL || 'MAIL';
    // Dry runs may price an alternate print spec without touching the
    // live PACKAGES defaults.
    const pkg = body.dryRun && body.podPackageId ? body.podPackageId : PACKAGES[tier];
    const shippingAddress = mapAddress(body);
    const lineItem = {
        external_id: bookRef,
        title: 'LumiFables Personalized Storybook',
        cover: { source_url: fileUrl(process.env.URL, bookRef, 'cover') },
        interior: { source_url: fileUrl(process.env.URL, bookRef, 'interior') },
        pod_package_id: pkg,
        quantity: 1
    };

    try {
        // 1. OAuth
        const tokenRes = await fetch(`${base}/auth/realms/glasstree/protocol/openid-connect/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'client_credentials',
                client_id: clientId,
                client_secret: clientSecret
            }).toString(),
            signal: AbortSignal.timeout(20000)
        });
        const token = (await tokenRes.json().catch(() => ({})))?.access_token;
        if (!token) throw new Error(`Lulu auth failed (${tokenRes.status})`);
        const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

        // 2. Cost calculation — validates SKU/address/shipping before ordering
        const costRes = await fetch(`${base}/print-job-cost-calculations/`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
                line_items: [{ pod_package_id: pkg, page_count: pageCount, quantity: 1 }],
                shipping_address: shippingAddress,
                shipping_level: shippingLevel
            }),
            signal: AbortSignal.timeout(30000)
        });
        const cost = await costRes.json().catch(() => ({}));
        if (!costRes.ok) {
            console.error('LULU_COST_FAILED ' + JSON.stringify(cost).slice(0, 500));
            await recordStatus(event, bookRef, { ok: false, stage: 'cost_calculation', detail: cost });
            return json(502, { error: 'cost_calculation_failed', detail: cost });
        }
        console.log(`LULU_COST session=${body.stripeSessionId || ''} total=${cost.total_cost_incl_tax ?? cost.total_cost_excl_tax ?? '?'} ${cost.currency || ''}`);
        if (body.dryRun) {
            // Cost preview only — no print job is created.
            return json(200, { ok: true, dryRun: true, environment: base.includes('sandbox') ? 'sandbox' : 'production', cost });
        }

        // 3. Create the print job
        const jobRes = await fetch(`${base}/print-jobs/`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
                external_id: body.stripeSessionId || bookRef,
                contact_email: body.contactEmail || 'hello@lumifables.com',
                production_delay_minutes: Number(process.env.LULU_PRODUCTION_DELAY_MIN || 60),
                line_items: [lineItem],
                shipping_address: shippingAddress,
                shipping_level: shippingLevel
            }),
            signal: AbortSignal.timeout(30000)
        });
        const job = await jobRes.json().catch(() => ({}));
        if (!jobRes.ok) {
            console.error('LULU_JOB_FAILED ' + JSON.stringify(job).slice(0, 500));
            await recordStatus(event, bookRef, { ok: false, stage: 'print_job', detail: job });
            return json(502, { error: 'print_job_failed', detail: job });
        }
        console.log(`LULU_JOB_CREATED session=${body.stripeSessionId || ''} job=${job.id} status=${job.status}`);
        await recordStatus(event, bookRef, { ok: true, luluJobId: job.id, status: job.status });
        return json(200, { orderId: job.id, status: job.status });
    } catch (error) {
        console.error('lulu-order error:', error);
        return json(500, { error: 'Internal error', detail: error.message });
    }
};
