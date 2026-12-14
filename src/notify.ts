import { redact } from "./policy.js";

export async function postWebhook(event: string, payload: Record<string, unknown>): Promise<void> {
  const url = process.env.TOMIA_WEBHOOK_URL;
  if (!url) return;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(process.env.TOMIA_WEBHOOK_TOKEN ? { authorization: `Bearer ${process.env.TOMIA_WEBHOOK_TOKEN}` } : {}) },
    body: JSON.stringify(JSON.parse(redact(JSON.stringify({ event, ...payload, ts: new Date().toISOString() }))) as Record<string, unknown>),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Webhook failed: ${response.status} ${await response.text()}`);
}
