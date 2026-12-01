// Netlify BACKGROUND Function — NanoGPT job worker.
//
// Image generation (Seedream) takes 30–80 seconds and a full story call can
// take 20–40 — far beyond the ~10s limit of a normal function. So generation
// runs here (background functions get 15 minutes): the client generates a
// jobId, POSTs { jobId, kind: 'chat' | 'image', body } to this function, and
// polls /.netlify/functions/nanogpt (the status function) for the result.
// Results are handed over through Netlify Blobs (store "nanogpt-jobs",
// key = jobId) and deleted by the status function once read.
//
// Guarded by netlify/lib/guard.js: origin allowlist, Turnstile (when
// TURNSTILE_SECRET_KEY is set) and a per-IP daily cap. Only the models this
// app uses are forwarded.
//
// Environment variables:
//   NANOGPT_API_KEY        required (also accepts the name nano_gpt_key)
//   NANOGPT_TEXT_MODEL     optional override for the chat model
//   NANOGPT_IMAGE_MODEL    optional override for the image model
//   NANOGPT_PROBE_ENABLED  set to 'true' to allow the kind:'probe' diagnostic

import { getStore, connectLambda } from '@netlify/blobs';
import {
    guardRequest,
    DEFAULT_CHAT_DAILY_CAP,
    DEFAULT_IMAGE_DAILY_CAP,
    GLOBAL_IMAGE_DAILY_CAP,
} from '../lib/guard.js';

// These handlers run in Lambda compatibility mode, where the Blobs context
// is NOT injected automatically — connectLambda(event) wires it up from the
// invocation event. If NETLIFY_BLOBS_TOKEN is set (a Netlify personal access
// token), the store can also be configured manually as a fallback.
const SITE_ID = '1a7d41f4-b6cc-4788-bd12-dfed5930b521';
function jobsStore() {
    const token = process.env.NETLIFY_BLOBS_TOKEN;
    if (token) return getStore({ name: 'nanogpt-jobs', siteID: SITE_ID, token });
    return getStore('nanogpt-jobs');
}

const CHAT_URL = 'https://api.nano-gpt.com/api/v1/chat/completions';
const IMAGE_URL = 'https://api.nano-gpt.com/v1/images/generations';

// The proxy forwards the client's body to a paid API, so pin the models this
// app actually uses. A server-side env override is trusted and skips the check.
const ALLOWED_TEXT_MODELS = new Set(['openai/gpt-4o-mini']);
const ALLOWED_IMAGE_MODELS = new Set(['bytedance/seedream-v5.5']);

export const handler = async (event) => {
    try { connectLambda(event); } catch { /* manual config may still apply */ }
    let jobId, kind, body;
    try {
        ({ jobId, kind, body } = JSON.parse(event.body || '{}'));
    } catch (e) {
        console.error('nanogpt-job: invalid JSON body');
        return { statusCode: 400 };
    }
    if (!jobId) {
        console.error('nanogpt-job: missing jobId');
        return { statusCode: 400 };
    }

    let store;
    try {
        store = jobsStore();
    } catch (error) {
        // Without the job store there is nowhere to hand the result over.
        // Fail loudly in the logs, quietly to the caller (background functions
        // ignore the response).
        console.error('nanogpt-job: Blobs unavailable:', error.message);
        return { statusCode: 202 };
    }

    async function put(record) {
        await store.setJSON(jobId, { ...record, createdAt: Date.now() });
    }

    const denied = await guardRequest(event, {
        bucket: kind === 'image' ? 'image' : 'chat',
        cap: kind === 'image' ? DEFAULT_IMAGE_DAILY_CAP : DEFAULT_CHAT_DAILY_CAP,
        globalCap: kind === 'image' ? GLOBAL_IMAGE_DAILY_CAP : undefined,
    });
    if (denied) {
        // Background-function responses never reach the client, so a refusal
        // that lives only in this return value looks to the client like a job
        // that runs forever — it polls a jobId that was never started until
        // its timeout. Mirror the refusal into the job record instead: the
        // client's first poll surfaces the real reason (e.g. the daily cap)
        // immediately.
        try {
            const message = JSON.parse(denied.body || '{}').error || 'Generation request was refused';
            await put({ status: 'error', error: message });
        } catch { /* best effort — the client timeout remains the fallback */ }
        return denied;
    }

    if (kind === 'probe' && process.env.NANOGPT_PROBE_ENABLED !== 'true') {
        return { statusCode: 403, body: JSON.stringify({ error: 'Probe disabled' }) };
    }

    const apiKey = process.env.NANOGPT_API_KEY || process.env.nano_gpt_key;

    if (!apiKey) {
        await put({ status: 'error', error: 'not_configured' });
        return { statusCode: 202 };
    }

    const headers = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
    };

    try {
        if (kind === 'probe') {
            // Diagnostic: mark every step so a hang localizes to one stage.
            await put({ status: 'working', stage: 'probe-start' });
            const chatRes = await fetch(CHAT_URL, {
                method: 'POST', headers,
                body: JSON.stringify({ model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'Reply with the JSON {"ok": true}' }], response_format: { type: 'json_object' } }),
                signal: AbortSignal.timeout(60000)
            });
            await put({ status: 'working', stage: `probe-chat-headers-${chatRes.status}` });
            const chatText = await chatRes.text();
            await put({ status: 'working', stage: `probe-chat-body-${chatText.length}` });
            const imgRes = await fetch(IMAGE_URL, {
                method: 'POST', headers,
                body: JSON.stringify({ model: 'bytedance/seedream-v5.5', prompt: 'a red circle on white', size: '1k', n: 1 }),
                signal: AbortSignal.timeout(180000)
            });
            await put({ status: 'working', stage: `probe-image-headers-${imgRes.status}` });
            const imgText = await imgRes.text();
            await put({ status: 'done', result: { probe: true, imageBodyLength: imgText.length, imageBodyStart: imgText.slice(0, 120) } });
            return { statusCode: 202 };
        }

        if (kind === 'chat') {
            if (process.env.NANOGPT_TEXT_MODEL) {
                body.model = process.env.NANOGPT_TEXT_MODEL;
            } else if (!ALLOWED_TEXT_MODELS.has(body?.model)) {
                await put({ status: 'error', error: `Model not allowed: ${body?.model}` });
                return { statusCode: 403 };
            }
            await put({ status: 'working', stage: 'generating' });
            const res = await fetch(CHAT_URL, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(180000)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                console.error('NanoGPT chat error:', res.status, JSON.stringify(data).slice(0, 300));
                await put({ status: 'error', error: data.error?.message || `NanoGPT chat failed (${res.status})` });
                return { statusCode: 202 };
            }
            await put({ status: 'done', result: data });
            return { statusCode: 202 };
        }

        if (kind === 'image') {
            if (process.env.NANOGPT_IMAGE_MODEL) {
                body.model = process.env.NANOGPT_IMAGE_MODEL;
            } else if (!ALLOWED_IMAGE_MODELS.has(body?.model)) {
                await put({ status: 'error', error: `Model not allowed: ${body?.model}` });
                return { statusCode: 403 };
            }
            await put({ status: 'working', stage: 'generating' });
            const res = await fetch(IMAGE_URL, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(240000)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                console.error('NanoGPT image error:', res.status, JSON.stringify(data).slice(0, 300));
                await put({ status: 'error', error: data.error?.message || `NanoGPT image failed (${res.status})` });
                return { statusCode: 202 };
            }

            const first = data.data?.[0];
            if (!first) {
                await put({ status: 'error', error: 'NanoGPT returned no image' });
                return { statusCode: 202 };
            }
            if (first.b64_json) {
                await put({ status: 'done', result: { dataUrl: `data:image/png;base64,${first.b64_json}` } });
                return { statusCode: 202 };
            }
            if (first.url) {
                // Signed URLs expire (~24h) — download now, hand over base64.
                await put({ status: 'working', stage: 'downloading' });
                const imgRes = await fetch(first.url, { signal: AbortSignal.timeout(60000) });
                if (!imgRes.ok) {
                    await put({ status: 'error', error: 'Failed to download generated image' });
                    return { statusCode: 202 };
                }
                const buf = Buffer.from(await imgRes.arrayBuffer());
                const mime = imgRes.headers.get('content-type') || 'image/png';
                await put({ status: 'done', result: { dataUrl: `data:${mime};base64,${buf.toString('base64')}` } });
                return { statusCode: 202 };
            }
            await put({ status: 'error', error: 'NanoGPT image response had neither b64_json nor url' });
            return { statusCode: 202 };
        }

        await put({ status: 'error', error: `Unknown kind "${kind}"` });
        return { statusCode: 202 };
    } catch (error) {
        console.error('nanogpt-job error:', error);
        try {
            await put({ status: 'error', error: 'Internal error during generation' });
        } catch { /* store unavailable — client will time out and surface it */ }
        return { statusCode: 202 };
    }
};
