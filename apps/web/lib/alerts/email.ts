/** One e-mail through the Resend REST API. Never throws; `detail` never contains the API key. */
const RESEND_URL = "https://api.resend.com/emails";
const DETAIL_MAX = 200;

export type SendEmailResult = { ok: true; id: string } | { ok: false; detail: string };

export interface SendEmailInput {
  apiKey: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  fetch: typeof globalThis.fetch;
  timeoutMs?: number;
}

export async function sendEmail({ apiKey, from, to, subject, text, html, fetch, timeoutMs = 5000 }: SendEmailInput): Promise<SendEmailResult> {
  const clean = (s: string) => (apiKey ? s.replaceAll(apiKey, "[redacted]") : s).slice(0, DETAIL_MAX);
  try {
    const res = await fetch(RESEND_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to, subject, text, html }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, detail: clean(`HTTP ${res.status}: ${await res.text().catch(() => "")}`) };
    const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
    return { ok: true, id: String(body?.id ?? "") };
  } catch (e) {
    if (e instanceof Error && e.name === "TimeoutError") return { ok: false, detail: "timeout" };
    return { ok: false, detail: clean(e instanceof Error ? e.message : String(e)) };
  }
}
