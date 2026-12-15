// Compatibility of the Telegram bot with this branch's assignment lifecycle, on a
// disposable local database with a fake Telegram. Run after `npm run build`:
//   node scripts/local-test-db.mjs
//   node scripts/verify-bot-compat-db.mjs --local iosis_restore_test --url http://127.0.0.1:3120 --allow-writes

import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomInt } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveSuiteTarget } from "./lib/db-suite-target.mjs";
import { buildLocalEnv } from "./lib/local-test-target.mjs";
import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!process.argv.includes("--local")) {
  console.error("REFUSED: this test runs on a disposable local database only (--local).");
  process.exit(2);
}

await runDbSuite({ tag: "bot", title: "bot compatibility" }, async (h) => {
  const { admin, check, createUsers, session, http, newShift, scheduledData, prefix, baseUrl } = h;
  const target = resolveSuiteTarget({ argv: process.argv, env: {}, purpose: "write-test" });
  const log = path.join(os.tmpdir(), `${prefix}telegram.log`);
  const secrets = { TELEGRAM_WEBHOOK_SECRET: "test-webhook", TELEGRAM_CALLBACK_SECRET: "test-callback", TELEGRAM_BOT_TOKEN: "test-token" };
  const server = spawn(
    process.execPath,
    ["--import", pathToFileURL(path.join(ROOT, "scripts", "lib", "fake-telegram.mjs")).href, path.join(ROOT, "node_modules", "next", "dist", "bin", "next"), "start", "--hostname", "127.0.0.1", "--port", new URL(baseUrl).port],
    { cwd: ROOT, env: { ...buildLocalEnv(process.env, target.url), ...secrets, FAKE_TELEGRAM_LOG: log }, stdio: "ignore" },
  );
  try {
    for (let i = 0; i < 150; i += 1) {
      try {
        await fetch(`${baseUrl}/api/auth/me`);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    const messages = () => {
      if (!existsSync(log)) return [];
      const contents = readFileSync(log, "utf8").trim();
      return contents ? contents.split("\n").map((line) => JSON.parse(line)) : [];
    };
    const take = async ({ quietMs = 300, maxWaitMs = 5000 } = {}) => {
      const { statSync } = await import("node:fs");
      const startedAt = Date.now();
      let lastChangeAt = startedAt;
      let lastSize = existsSync(log) ? statSync(log).size : 0;

      while (Date.now() - startedAt < maxWaitMs) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const currentSize = existsSync(log) ? statSync(log).size : 0;

        if (currentSize !== lastSize) {
          lastSize = currentSize;
          lastChangeAt = Date.now();
        }

        if (Date.now() - lastChangeAt >= quietMs) break;
      }

      const all = messages();
      rmSync(log, { force: true });
      return all;
    };

    const responseOf = async (id) => (await admin.assignment.findUnique({ where: { id }, select: { responseStatus: true } }))?.responseStatus;

    const u = await createUsers([["m", "MANAGER"], ["w", "WORKER"], ["x", "WORKER"]]);
    const numbers = {};
    // The webhook looks people up by numeric Telegram id; the suite cleanup needs its own prefix back.
    const originals = await admin.user.findMany({ where: { id: { in: [u.w.id] } }, select: { id: true, telegramId: true } });
    numbers.w = randomInt(1_000_000_000, 2_000_000_000);
    await admin.user.update({ where: { id: u.w.id }, data: { telegramId: String(numbers.w) } });
    for (const user of Object.values(u)) await session(user.id);

    try {
      await take();
      const created = await http("POST", "/api/assignments", u.m.id, { title: `${prefix}task`, assigneeId: u.w.id });
      const taskId = created.body?.assignment?.id;
      check("manager creates a simple task", created.status === 201 && (await responseOf(taskId)) === "NOT_REQUIRED", `${created.status}`);
      let sent = await take();
      check("the new task message has no response buttons", sent.length === 1 && !sent[0].body.reply_markup && !/accept|decline/i.test(sent[0].body.text), `${sent.length}`);

      const edit = { title: `${prefix}task edited`, description: "details", assigneeId: u.w.id, dueAt: "2031-05-01" };
      const edited = await http("PATCH", `/api/assignments/${taskId}`, u.m.id, edit);
      check("manager edits a simple task", edited.status === 200 && edited.body.changed === true && edited.body.assignment.title === edit.title, `${edited.status}`);
      check("one notification without buttons after the edit", ((sent = await take()), sent.length === 1 && !sent[0].body.reply_markup), `${sent.length}`);
      const again = await http("PATCH", `/api/assignments/${taskId}`, u.m.id, edit);
      check("the same edit again changes and sends nothing", again.body?.changed === false && (await take()).length === 0, `${again.status}`);
      check("a worker cannot edit", (await http("PATCH", `/api/assignments/${taskId}`, u.w.id, edit)).status === 403);
      check("scheduling fields are refused", (await http("PATCH", `/api/assignments/${taskId}`, u.m.id, { ...edit, shiftId: "x" })).status === 400);
      const reassigned = await http("PATCH", `/api/assignments/${taskId}`, u.m.id, { ...edit, assigneeId: u.x.id });
      check("manager reassigns a simple task; it stays without a response", reassigned.status === 200 && (await responseOf(taskId)) === "NOT_REQUIRED", `${reassigned.status}`);
      check("reassignment messages have no buttons", ((sent = await take()), sent.length === 2 && sent.every((m) => !m.body.reply_markup)), `${sent.length}`);
      await http("PATCH", `/api/assignments/${taskId}`, u.m.id, edit);
      await take();
      const audit = await admin.auditEvent.findMany({ where: { entityId: taskId, action: "assignment.update" } });
      check("the edit is audited without task text", audit.length === 3 && !JSON.stringify(audit).includes("details"), `${audit.length}`);
      const progress = await http("PATCH", `/api/assignments/${taskId}`, u.w.id, { status: "IN_PROGRESS", expectedStatus: "TODO" });
      check("the worker still changes progress", progress.status === 200 && (await take()).length === 1, `${progress.status}`);

      const shift = await newShift(u.m.id);
      const scheduled = await admin.assignment.create({ data: scheduledData(shift, u.w.id, u.m.id, "PENDING") });
      const refused = await http("PATCH", `/api/assignments/${scheduled.id}`, u.m.id, edit);
      check("a shift assignment cannot be edited as a task", refused.status === 409 && refused.body?.code === "USE_SCHEDULED_ENDPOINT", `${refused.status}`);
      await take();

      const state = async () => JSON.stringify(await admin.assignment.findMany({ where: { id: { in: [taskId, scheduled.id] } }, orderBy: { id: "asc" } }));
      const before = await state();
      const hook = (update, secret = secrets.TELEGRAM_WEBHOOK_SECRET) =>
        http("POST", "/api/telegram/webhook", null, { update_id: 1, ...update }, { "x-telegram-bot-api-secret-token": secret });
      check("a wrong webhook secret is refused", (await hook({}, "wrong-secret")).status === 401);
      const sign = (payload) => `${payload}:${createHmac("sha256", secrets.TELEGRAM_CALLBACK_SECRET).update(payload).digest("hex").slice(0, 16)}`;
      for (const [label, data] of [["accept button", sign(`a:${scheduled.id}:a`)], ["decline button", sign(`a:${scheduled.id}:d`)], ["decline reason button", `r:${scheduled.id}:x`]]) {
        const response = await hook({
          callback_query: {
            id: "1",
            data,
            from: { id: numbers.w },
            message: { chat: { id: numbers.w, type: "private" } },
          },
        });
        sent = await take();
        check(`${label}: answered as unavailable, nothing else sent`, response.status === 200 && sent.length === 1 && sent[0].method === "answerCallbackQuery" && /temporarily unavailable/.test(sent[0].body.text), `${response.status} ${sent.length}`);
      }
      const from = { id: numbers.w };
    const command = async (text) => {
      const response = await hook({
        message: {
          text,
          chat: { id: numbers.w, type: "private" },
          from,
        },
      });
      return {
        status: response.status,
        text: (await take()).map((m) => m.body.text).join("\n"),
      };
    };
      const comment = await command(`/declinecomment ${scheduled.id} no`);
      check("/declinecomment is answered as unavailable", comment.status === 200 && /temporarily unavailable/.test(comment.text), `${comment.status}`);
      check("no webhook call changed an assignment", (await state()) === before);
      const schedule = await command("/schedule");
      check("/schedule lists simple tasks and scheduled shifts", schedule.status === 200 && schedule.text.includes(edit.title) && schedule.text.includes(shift.title), `${schedule.status}`);
      const help = await command("/help");
      check("/help no longer offers /declinecomment", help.status === 200 && !help.text.includes("/declinecomment"), `${help.status}`);
    } finally {
      for (const o of originals) await admin.user.update({ where: { id: o.id }, data: { telegramId: o.telegramId } });
    }
  } finally {
    rmSync(log, { force: true });
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
    else server.kill();
  }
});
