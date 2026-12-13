// Synthetic accounts and their sessions, inserted straight into the disposable
// local database. No sign-in route or guard is changed for the tests.

import { PrismaClient } from "@prisma/client";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { evaluateLocalTarget } from "../scripts/lib/local-test-target.mjs";
import { AUTH_DIR, USERS } from "./users";

export default async function globalSetup() {
  if (!evaluateLocalTarget(process.env.DATABASE_URL ?? "").ok) throw new Error("Refusing to seed: not a local test database.");
  const prisma = new PrismaClient();
  mkdirSync(AUTH_DIR, { recursive: true });
  try {
    for (const [key, user] of Object.entries(USERS)) {
      await prisma.user.create({ data: { id: user.id, telegramId: `dev-itest-e2e-${key}`, displayName: user.name, role: user.role } });
      if (user.specializations.length) await prisma.employeeProfile.create({ data: { userId: user.id, specializations: [...user.specializations] } });
      const token = randomBytes(32).toString("base64url");
      await prisma.authSession.create({
        data: { id: createHash("sha256").update(token).digest("hex"), userId: user.id, expiresAt: new Date(Date.now() + 6 * 3_600_000) },
      });
      const cookie = { name: "iosis_session", value: token, domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" as const };
      writeFileSync(path.join(AUTH_DIR, `${key}.json`), JSON.stringify({ cookies: [cookie], origins: [] }));
    }
  } finally {
    await prisma.$disconnect();
  }
}
