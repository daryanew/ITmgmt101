// Preloaded into a local test server only (node --import): calls to the Telegram
// Bot API are written to FAKE_TELEGRAM_LOG instead of being sent.
import { appendFileSync } from "node:fs";

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith("https://api.telegram.org/")) return realFetch(input, init);
  appendFileSync(process.env.FAKE_TELEGRAM_LOG, `${JSON.stringify({ method: url.split("/").pop(), body: JSON.parse(init.body) })}\n`);
  return Response.json({ ok: true, result: {} });
};
