// Transactional email.
//
// Netlify has no built-in sender, so this talks to Resend's REST API when
// RESEND_API_KEY is configured. Until then it logs and reports skipped — the
// caller must never treat a missing sender as a failed order.
//
//   RESEND_API_KEY   re_...
//   EMAIL_FROM       default "LumiFables <hello@lumifables.com>"

const RESEND_URL = 'https://api.resend.com/emails';

export function emailConfigured() {
    return Boolean(process.env.RESEND_API_KEY);
}

export async function sendEmail({ to, subject, text, html, replyTo }) {
    if (!to) return { ok: false, skipped: 'no-recipient' };
    if (!emailConfigured()) {
        console.log(`EMAIL_SKIPPED reason=not_configured to=${to} subject="${subject}"`);
        return { ok: false, skipped: 'not-configured' };
    }

    try {
        const res = await fetch(RESEND_URL, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: process.env.EMAIL_FROM || 'LumiFables <hello@lumifables.com>',
                to: [to],
                subject,
                text,
                ...(html ? { html } : {}),
                ...(replyTo ? { reply_to: replyTo } : {}),
            }),
            signal: AbortSignal.timeout(15000),
        });

        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            console.error('EMAIL_FAILED', res.status, JSON.stringify(body).slice(0, 300));
            return { ok: false, error: body.message || `Resend ${res.status}` };
        }
        return { ok: true, id: body.id || null };
    } catch (error) {
        console.error('EMAIL_ERROR', error.message);
        return { ok: false, error: error.message };
    }
}
