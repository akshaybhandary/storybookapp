// Netlify Function — mints a short-lived upload token for one print order.
//
// Called once per print checkout, before the browser uploads the interior and
// cover PDFs. It also allocates the order reference, so the client never picks
// one and an attacker cannot pre-register a reference to squat on.
//
// The mint itself is guarded (origin allowlist, Turnstile when configured, and
// a per-IP daily cap), so a script cannot farm tokens to fill Blobs storage.

import crypto from 'crypto';
import { guardRequest, json, preflight } from '../lib/guard.js';
import { mintUploadToken, uploadTokensConfigured } from '../lib/uploadToken.js';

// One book needs one token; a few retries per day is plenty for a real buyer.
const DAILY_MINT_CAP = 10;

export const handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') return preflight(event);
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' }, event);

    if (!uploadTokensConfigured()) {
        return json(501, {
            error: 'not_configured',
            message: 'Print ordering is not configured yet.',
        }, event);
    }

    const blocked = await guardRequest(event, { bucket: 'upload-token', cap: DAILY_MINT_CAP });
    if (blocked) return blocked;

    const orderRef = crypto.randomUUID();
    const minted = mintUploadToken(orderRef);
    if (!minted) {
        return json(501, { error: 'not_configured', message: 'Print ordering is not configured yet.' }, event);
    }

    return json(200, { orderRef, ...minted }, event);
};
