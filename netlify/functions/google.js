// Netlify Function — secure proxy for Google AI Studio (Gemini) API.
//
// Guarded by netlify/lib/guard.js: origin allowlist, Turnstile (when
// TURNSTILE_SECRET_KEY is set) and a per-IP daily cap. Only the endpoints this
// app uses are forwarded, so the key cannot be spent on other models.

import { guardRequest, json, preflight, corsHeaders, DEFAULT_IMAGE_DAILY_CAP } from '../lib/guard.js';

const API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

// Exact endpoint paths the client calls (src/services/googleAPI.js).
const ALLOWED_ENDPOINTS = new Set([
    'models/gemini-2.5-flash:generateContent',
    'models/gemini-2.5-flash-image:generateContent',
    'models/imagen-3.0-generate-001:predict',
]);

export async function handler(event) {
    if (event.httpMethod === 'OPTIONS') return preflight(event);

    if (event.httpMethod !== 'POST') {
        return json(405, { error: 'Method not allowed' }, event);
    }

    const denied = await guardRequest(event, { bucket: 'image', cap: DEFAULT_IMAGE_DAILY_CAP });
    if (denied) return denied;

    let endpoint, body;
    try {
        ({ endpoint, body } = JSON.parse(event.body));
    } catch {
        return json(400, { error: 'Invalid JSON body' }, event);
    }

    if (!ALLOWED_ENDPOINTS.has(endpoint)) {
        console.warn('google proxy rejected endpoint:', endpoint);
        return json(403, { error: `Endpoint not allowed: ${endpoint}` }, event);
    }

    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
        console.error('GOOGLE_API_KEY not configured');
        return json(500, { error: 'API key not configured' }, event);
    }

    const url = `${API_BASE_URL}/${endpoint}?key=${apiKey}`;
    const startTime = Date.now();

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });

        const data = await response.text();
        console.log(`${endpoint} — ${response.status} in ${Date.now() - startTime}ms`);

        // Pass the provider payload through unchanged: the client parses it.
        return {
            statusCode: response.status,
            headers: corsHeaders(event),
            body: data
        };
    } catch (error) {
        console.error('google proxy error:', error.message);
        return json(500, { error: 'Internal server error', message: error.message }, event);
    }
}
