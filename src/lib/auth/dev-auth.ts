import { headers } from "next/headers";
import type { UserRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  DEV_PERSONAS,
  checkDevAuthEnvironment,
  checkDevAuthRequest,
  findDevPersona,
  isDevTelegramId,
} from "@/lib/dev/dev-environment.mjs";

export type DevSignInOption = {
  key: string;
  label: string;
  displayName: string;
  role: UserRole;
};

const loggedReasons = new Set<string>();

function logDisabled(reason: string | undefined) {
  if (!reason || process.env.NODE_ENV !== "development" || loggedReasons.has(reason)) return;
  loggedReasons.add(reason);
  console.info(`[dev-auth] Development sign-in is disabled: ${reason}.`);
}

/**
 * True only when every environment and request check passes. Never throws and
 * never reveals why to the client; the reason is logged on the server only.
 */
export async function isDevAuthAvailable(mode: "page" | "api"): Promise<boolean> {
  const environment = checkDevAuthEnvironment(process.env);
  if (!environment.enabled) {
    logDisabled(environment.reason);
    return false;
  }

  const request = checkDevAuthRequest(await headers(), mode);
  if (!request.ok) {
    logDisabled(request.reason);
    return false;
  }

  return true;
}

/**
 * Sign-in options for the development panel: only allowlisted personas that
 * exist in the database, are active, and still have their expected role.
 */
export async function getDevSignInOptions(): Promise<DevSignInOption[]> {
  const users = await prisma.user.findMany({
    where: { telegramId: { in: DEV_PERSONAS.map((persona) => persona.telegramId) } },
    select: { telegramId: true, displayName: true, role: true, isActive: true },
  });
  const byTelegramId = new Map(users.map((user) => [user.telegramId, user]));

  return DEV_PERSONAS.flatMap((persona) => {
    const user = byTelegramId.get(persona.telegramId);
    if (!user || !user.isActive || user.role !== persona.role) return [];
    return [{ key: persona.key, label: persona.label, displayName: user.displayName, role: persona.role }];
  });
}

export type DevPersonaResolution =
  | { ok: true; userId: string; personaKey: string }
  | { ok: false; status: 400 | 403; error: string };

/** Maps an allowlisted persona key to an active database user with the expected role. */
export async function resolveDevPersona(personaKey: unknown): Promise<DevPersonaResolution> {
  const persona = findDevPersona(personaKey);
  if (!persona || !isDevTelegramId(persona.telegramId)) {
    return { ok: false, status: 400, error: "Unknown demo user." };
  }

  const user = await prisma.user.findUnique({ where: { telegramId: persona.telegramId } });
  if (!user || !user.isActive || user.role !== persona.role || !isDevTelegramId(user.telegramId)) {
    return { ok: false, status: 403, error: "This demo user is not available. Run the seed script." };
  }

  return { ok: true, userId: user.id, personaKey: persona.key };
}
