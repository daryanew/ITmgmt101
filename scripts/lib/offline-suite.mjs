// Module stubs and reporting shared by the offline service suites: the real
// TypeScript services run against the in-memory database in globalThis.__db.

import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const src = (relative) => pathToFileURL(path.join(ROOT, "src", relative)).href;

const stubs = {
  "@/lib/prisma": `export const prisma = new Proxy({}, { get: (_, key) => globalThis.__db[key] });`,
  "@/lib/auth/session": `export async function getCurrentUser() { return null; }`,
  "next/server": `export const NextResponse = { json(body, init) { return { body, status: init?.status ?? 200 }; } };`,
};
registerHooks({
  resolve(specifier, ctx, nextResolve) {
    if (Object.hasOwn(stubs, specifier)) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
    if (specifier.startsWith("@/")) return { url: src(`${specifier.slice(2)}.ts`), shortCircuit: true };
    try {
      return nextResolve(specifier, ctx);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, ctx);
      throw error;
    }
  },
});

export const load = (relative) => import(src(relative));
export const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");

export function suite(title) {
  const results = [];
  return {
    check: (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail }),
    /** Runs a call and returns { value } or { error, code }. */
    attempt: async (fn) => {
      try {
        return { value: await fn() };
      } catch (error) {
        return { error, code: error.code ?? error.status };
      }
    },
    finish() {
      const failed = results.filter((r) => !r.ok);
      for (const r of failed) console.log(`FAIL  ${r.name}  ${r.detail}`);
      console.log(failed.length ? `${failed.length} of ${results.length} ${title} checks failed.` : `All ${results.length} ${title} checks passed.`);
      process.exitCode = failed.length ? 1 : 0;
    },
  };
}
