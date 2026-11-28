// Netlify serverless function to proxy OpenRouter API calls
// This hides your API key from the client.
//
// Guarded by netlify/lib/guard.js: origin allowlist, Turnstile (when
// TURNSTILE_SECRET_KEY is set) and a per-IP daily cap. Only the models this
// app actually uses may be requested, so the key cannot be rented out for
// someone else's expensive model.

import { guardRequest, json, preflight, DEFAULT_CHAT_DAILY_CAP } from '../lib/guard.js';

const ALLOWED_MODELS = new Set([
    'google/gemini-2.5-flash',
    'google/gemini-2.5-flash-image',
]);

export async function handler(event) {
    const requestId = Date.now().toString(36);

    if (event.httpMethod === 'OPTIONS') return preflight(event);

    // Only allow POST
    if (event.httpMethod !== 'POST') {
        return json(405, { error: 'Method not allowed' }, event);
    }

    const denied = await guardRequest(event, { bucket: 'chat', cap: DEFAULT_CHAT_DAILY_CAP });
    if (denied) return denied;

    let body;
    try {
        body = JSON.parse(event.body);
    } catch {
        return json(400, { error: 'Invalid JSON body' }, event);
    }

    if (!ALLOWED_MODELS.has(body.model)) {
        console.warn(`[${requestId}] Rejected model: ${body.model}`);
        return json(403, { error: `Model not allowed: ${body.model}`, requestId }, event);
    }

    // Get API key from environment variable (set in Netlify dashboard)
    const apiKey = process.env.OPENROUTER_API_KEY;

    if (!apiKey) {
        console.error(`[${requestId}] CRITICAL: OPENROUTER_API_KEY not configured`);
        return json(500, { error: 'API key not configured', requestId }, event);
    }

    const startTime = Date.now();
    console.log(`[${requestId}] ${body.model} · ${body.messages?.length || 0} messages`);

    try {
        const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'https://lumifables.com',
                'X-Title': 'LumiFables'
            },
            body: JSON.stringify(body)
        });

        const duration = Date.now() - startTime;
        const data = await response.json().catch(() => ({}));

        if (!response.ok) {
            console.error(`[${requestId}] OpenRouter ${response.status} in ${duration}ms:`,
                JSON.stringify(data).slice(0, 300));
        } else {
            console.log(`[${requestId}] ok in ${duration}ms · ${data.usage?.total_tokens || '?'} tokens`);
        }

        return json(response.status, {
            ...data,
            _debug: { requestId, duration, timestamp: new Date().toISOString() }
        }, event, { 'X-Request-Id': requestId });
    } catch (error) {
        console.error(`[${requestId}] EXCEPTION:`, error.message);
        return json(500, {
            error: 'Failed to call API',
            message: error.message,
            requestId
        }, event, { 'X-Request-Id': requestId });
    }
}
