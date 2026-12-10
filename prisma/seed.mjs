// Repeatable development seed: 2 fictional managers + 20 fictional workers
// (22 demo users, defined in src/lib/dev/dev-environment.mjs). These numbers
// apply to demo data only; the application does not limit users per role.
//
// Run with: npm run db:seed   (Windows PowerShell: npm.cmd run db:seed)
//
// Safety:
//  - refuses to run when NODE_ENV=production or when DATABASE_URL is not the
//    designated development database (DEV_DATABASE_PROJECT_REF);
//  - only touches users whose telegramId starts with "dev-" (real Telegram IDs
//    are numeric), and aborts before writing anything if such a record exists
//    but does not look like one of our demo users;
//  - never deletes anything; writes all users in a single transaction.

import { PrismaClient } from "@prisma/client";
import {
  DEV_PERSONAS,
  checkDevDatabase,
  isDevTelegramId,
} from "../src/lib/dev/dev-environment.mjs";

class SeedAbort extends Error {}

function fail(message) {
  console.error(`[seed] Aborted: ${message}. Nothing was written.`);
  process.exit(1);
}

if (process.env.NODE_ENV === "production") {
  fail("NODE_ENV is production");
}

const database = checkDevDatabase(process.env);
if (!database.ok) {
  fail(database.reason);
}

for (const persona of DEV_PERSONAS) {
  if (!isDevTelegramId(persona.telegramId)) {
    fail(`persona ${persona.key} does not use the dev- prefix`);
  }
}

const prisma = new PrismaClient();

try {
  const existing = await prisma.user.findMany({
    where: { telegramId: { in: DEV_PERSONAS.map((persona) => persona.telegramId) } },
    select: { telegramId: true, username: true },
  });

  const conflicts = existing.filter((user) => {
    const persona = DEV_PERSONAS.find((candidate) => candidate.telegramId === user.telegramId);
    return !persona || user.username !== persona.username;
  });
  if (conflicts.length > 0) {
    throw new SeedAbort(
      `${conflicts.length} existing record(s) use a demo telegramId but do not look like demo users ` +
        `(${conflicts.map((user) => user.telegramId).join(", ")})`,
    );
  }

  const existingIds = new Set(existing.map((user) => user.telegramId));

  await prisma.$transaction(
    DEV_PERSONAS.map((persona) =>
      prisma.user.upsert({
        where: { telegramId: persona.telegramId },
        create: {
          telegramId: persona.telegramId,
          username: persona.username,
          displayName: persona.displayName,
          role: persona.role,
          isActive: true,
        },
        update: {
          displayName: persona.displayName,
          role: persona.role,
          isActive: true,
        },
      }),
    ),
  );

  const managers = DEV_PERSONAS.filter((persona) => persona.role === "MANAGER").length;
  const workers = DEV_PERSONAS.length - managers;
  const updated = existingIds.size;
  const created = DEV_PERSONAS.length - updated;
  console.log(`[seed] Demo users ready: ${managers} managers, ${workers} workers (created ${created}, updated ${updated}).`);
} catch (error) {
  if (error instanceof SeedAbort) {
    console.error(`[seed] Aborted: ${error.message}. Nothing was written.`);
    process.exitCode = 1;
  } else {
    console.error("[seed] Failed (transaction rolled back):", error instanceof Error ? error.message.split("\n").at(-1) : "unknown error");
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
}
