// Demonstration employee profiles for 21 of the 22 existing demo users
// (2 managers + 19 workers from src/lib/dev/dev-environment.mjs).
// worker-01 is excluded: its profile is maintained manually.
//
// All data is fictional and intended for local demonstrations only.
//
// Usage (Windows PowerShell):
//   Preview only, writes nothing (default):
//     node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --env-file=.env prisma/demo-profiles.mjs
//   Create the missing profiles:
//     node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --env-file=.env prisma/demo-profiles.mjs --apply
//
// Safety:
//  - refuses to run when NODE_ENV=production or when DATABASE_URL is not the
//    designated development database (DEV_DATABASE_PROJECT_REF);
//  - only works with the allowlisted demo users (telegramId "dev-…"), and
//    aborts before writing if any of them is missing or does not match the
//    expected username and role;
//  - never creates, updates or deletes User records (names, IDs, roles and
//    account statuses stay as they are);
//  - only CREATES profiles that do not exist yet. An existing profile (for
//    example one edited manually in the application) is never overwritten:
//    rows are inserted with ON CONFLICT DO NOTHING (createMany skipDuplicates);
//  - every profile is validated with the same server-side validation that the
//    PATCH /api/employees/[userId] endpoint uses;
//  - idempotent: running it again creates nothing new;
//  - phone numbers are intentionally left empty.

import path from "node:path";
import { registerHooks } from "node:module";
import { PrismaClient } from "@prisma/client";
import { DEV_PERSONAS, checkDevDatabase, isDevTelegramId } from "../src/lib/dev/dev-environment.mjs";

// Allow extensionless relative imports between the TypeScript source files.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { parseProfileUpdate } = await import("../src/lib/employees/validation.ts");

/** Fictional demonstration profiles, keyed by demo persona key. */
const DEMO_PROFILES = {
  "manager-01": {
    jobTitle: "Operations Manager",
    specializations: ["EVENT_COORDINATION"],
    managerNotes: "Leads daily scheduling and crew allocation. Primary contact for large corporate events.",
  },
  "manager-02": {
    jobTitle: "Technical Operations Manager",
    specializations: ["EVENT_COORDINATION", "EQUIPMENT_HANDLING"],
    managerNotes: "Oversees rental logistics and warehouse readiness. Backup for crew scheduling.",
  },
  // worker-01 is intentionally absent: that profile was created manually in
  // the application and must be preserved exactly as it is.
  "worker-02": {
    jobTitle: "Lighting Technician",
    specializations: ["LIGHTING_ENGINEERING"],
    managerNotes: "Reliable on conference lighting. Building experience with moving-head fixtures.",
  },
  "worker-03": {
    jobTitle: "Video Production Specialist",
    specializations: ["VIDEO_PRODUCTION"],
    managerNotes: "Handles multi-camera recording and live streaming setups.",
  },
  "worker-04": {
    jobTitle: "Stage Technician",
    specializations: ["STAGE_SETUP", "EQUIPMENT_HANDLING"],
    managerNotes: "Experienced with truss and stage deck assembly. Trained for work at height.",
  },
  "worker-05": {
    jobTitle: "Event Coordinator",
    specializations: ["EVENT_COORDINATION"],
    managerNotes: "Coordinates on-site crew and client communication during events.",
  },
  "worker-06": {
    jobTitle: "Lighting Designer",
    specializations: ["LIGHTING_ENGINEERING", "VIDEO_PRODUCTION"],
    managerNotes: "Designs lighting plots for concerts. Also operates LED screen content.",
  },
  "worker-07": {
    jobTitle: "Audio Technician",
    specializations: ["SOUND_ENGINEERING", "EQUIPMENT_HANDLING"],
    managerNotes: "Prepares audio kits for rental orders and assists with system checks.",
  },
  "worker-08": {
    jobTitle: "Rigging and Stage Technician",
    specializations: ["STAGE_SETUP"],
    managerNotes: "Prefers outdoor installations. Available for early load-in shifts.",
  },
  "worker-09": {
    jobTitle: "Recording Studio Engineer",
    specializations: ["RECORDING_STUDIO", "SOUND_ENGINEERING"],
    managerNotes: "Runs studio recording sessions and podcast production.",
  },
  "worker-10": {
    jobTitle: "Equipment Warehouse Technician",
    specializations: ["EQUIPMENT_HANDLING", "GENERAL_TECHNICAL_SUPPORT"],
    managerNotes: "Handles rental equipment check-in and check-out and basic maintenance.",
  },
  "worker-11": {
    jobTitle: "Video Technician",
    specializations: ["VIDEO_PRODUCTION", "GENERAL_TECHNICAL_SUPPORT"],
    managerNotes: "Sets up projectors, screens and video switching for conferences.",
  },
  "worker-12": {
    jobTitle: "Monitor Engineer",
    specializations: ["SOUND_ENGINEERING"],
    managerNotes: "Specializes in stage monitor mixes and wireless microphone coordination.",
  },
  "worker-13": {
    jobTitle: "Lighting Operator",
    specializations: ["LIGHTING_ENGINEERING", "STAGE_SETUP"],
    managerNotes: "Operates lighting consoles during live shows and assists with rig setup.",
  },
  "worker-14": {
    jobTitle: "Logistics and Equipment Technician",
    specializations: ["EQUIPMENT_HANDLING", "STAGE_SETUP"],
    managerNotes: "Handles loading and transport of equipment between the warehouse and venues.",
  },
  "worker-15": {
    jobTitle: "Assistant Event Coordinator",
    specializations: ["EVENT_COORDINATION", "GENERAL_TECHNICAL_SUPPORT"],
    managerNotes: "Supports coordinators with run sheets and on-site checklists.",
  },
  "worker-16": {
    jobTitle: "Live Streaming Technician",
    specializations: ["VIDEO_PRODUCTION", "SOUND_ENGINEERING"],
    managerNotes: "Combines audio and video for hybrid events and online broadcasts.",
  },
  "worker-17": {
    jobTitle: "Technical Support Specialist",
    specializations: ["GENERAL_TECHNICAL_SUPPORT"],
    managerNotes: "First point of contact for on-site equipment and presentation system issues.",
  },
  "worker-18": {
    jobTitle: "Junior Sound Technician",
    specializations: ["SOUND_ENGINEERING", "EQUIPMENT_HANDLING"],
    managerNotes: "Recently joined. Pair with a senior engineer on complex events.",
  },
  "worker-19": {
    jobTitle: "Lighting and Video Technician",
    specializations: ["LIGHTING_ENGINEERING", "VIDEO_PRODUCTION"],
    managerNotes: "Flexible across lighting and LED screen setups.",
  },
  "worker-20": {
    jobTitle: "Special Effects Technician",
    specializations: ["OTHER", "STAGE_SETUP"],
    managerNotes: "Operates haze, confetti and special effects equipment under safety guidelines.",
  },
};

const apply = process.argv.slice(2).includes("--apply");

function fail(message) {
  console.error(`[demo-profiles] Aborted: ${message}. Nothing was written.`);
  process.exit(1);
}

// ---------------------------------------------------------------- pre-checks
if (process.env.NODE_ENV === "production") fail("NODE_ENV is production");
const database = checkDevDatabase(process.env);
if (!database.ok) fail(database.reason);

// Every profile must belong to an allowlisted demo persona; manually
// maintained personas (worker-01) are excluded from this script entirely.
const EXCLUDED_PERSONAS = ["worker-01"];
const personaKeys = DEV_PERSONAS.map((persona) => persona.key);
const profileKeys = Object.keys(DEMO_PROFILES);
const expectedKeys = personaKeys.filter((key) => !EXCLUDED_PERSONAS.includes(key));
if (profileKeys.length !== expectedKeys.length || !expectedKeys.every((key) => profileKeys.includes(key))) {
  fail("demo profiles do not match the demo persona allowlist (minus excluded personas)");
}

const prepared = [];
for (const persona of DEV_PERSONAS.filter((candidate) => !EXCLUDED_PERSONAS.includes(candidate.key))) {
  if (!isDevTelegramId(persona.telegramId)) fail(`persona ${persona.key} does not use the dev- prefix`);
  const profile = DEMO_PROFILES[persona.key];
  // Same validation as the PATCH endpoint; phone is intentionally empty.
  const parsed = parseProfileUpdate({ ...profile, phone: null });
  if (!parsed.ok) fail(`profile ${persona.key} is invalid: ${JSON.stringify(parsed.errors)}`);
  prepared.push({ persona, value: parsed.value });
}

// ---------------------------------------------------------------- plan
const prisma = new PrismaClient();
try {
  const users = await prisma.user.findMany({
    where: { telegramId: { in: prepared.map(({ persona }) => persona.telegramId) } },
    select: { id: true, telegramId: true, username: true, role: true, employeeProfile: { select: { userId: true } } },
  });
  const byTelegramId = new Map(users.map((user) => [user.telegramId, user]));

  const plan = [];
  for (const { persona, value } of prepared) {
    const user = byTelegramId.get(persona.telegramId);
    if (!user) fail(`demo user ${persona.key} does not exist (this script never creates users)`);
    if (user.username !== persona.username || user.role !== persona.role) {
      fail(`demo user ${persona.key} does not match the expected username and role`);
    }
    plan.push({
      key: persona.key,
      userId: user.id,
      action: user.employeeProfile ? "keep (profile already exists)" : "create",
      data: {
        userId: user.id,
        jobTitle: value.jobTitle ?? null,
        specializations: value.specializations ?? [],
        phone: null,
        managerNotes: value.managerNotes ?? null,
      },
    });
  }

  for (const item of plan) {
    console.log(`${item.key.padEnd(11)} ${item.action.padEnd(30)} ${item.data.jobTitle} [${item.data.specializations.join(", ")}]`);
  }
  for (const key of EXCLUDED_PERSONAS) console.log(`${key.padEnd(11)} excluded (maintained manually, never touched)`);
  const toCreate = plan.filter((item) => item.action === "create");
  console.log(`[demo-profiles] ${toCreate.length} to create, ${plan.length - toCreate.length} kept unchanged.`);

  if (!apply) {
    console.log("[demo-profiles] Preview only. Nothing was written. Re-run with --apply to create the missing profiles.");
  } else if (toCreate.length === 0) {
    console.log("[demo-profiles] Nothing to do.");
  } else {
    // ON CONFLICT DO NOTHING: a profile created in the meantime is never overwritten.
    const result = await prisma.employeeProfile.createMany({
      data: toCreate.map((item) => item.data),
      skipDuplicates: true,
    });
    console.log(`[demo-profiles] Created ${result.count} profile(s). No existing profile or user was changed.`);
  }
} catch (error) {
  console.error("[demo-profiles] Failed:", error instanceof Error ? error.message.split("\n").at(-1) : "unknown error");
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
