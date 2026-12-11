import { NextResponse } from "next/server";
import { isDevAuthAvailable, resolveDevPersona } from "@/lib/auth/dev-auth";
import { createSession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";

// Development-only sign-in. Answers 404 unless every check in
// src/lib/dev/dev-environment.mjs passes (NODE_ENV=development,
// DEV_AUTH_ENABLED=true, loopback-only server, designated development
// database, local same-origin request).

export const dynamic = "force-dynamic";

function notFound() {
  return NextResponse.json({ error: "Not found." }, { status: 404 });
}

export async function POST(request: Request) {
  if (!(await isDevAuthAvailable("api"))) {
    return notFound();
  }

  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return NextResponse.json({ error: "Request body must be JSON." }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  // Only a persona key is accepted. Roles, user IDs and Telegram IDs sent by
  // the client are rejected outright.
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !("persona" in body)
  ) {
    return NextResponse.json({ error: "Choose a demo user." }, { status: 400 });
  }

  const resolution = await resolveDevPersona((body as { persona: unknown }).persona);
  if (!resolution.ok) {
    return NextResponse.json({ error: resolution.error }, { status: resolution.status });
  }

  await createSession(resolution.userId);
  await prisma.auditEvent.create({
    data: {
      actorId: resolution.userId,
      action: "auth.dev_login",
      entityType: "User",
      entityId: resolution.userId,
      metadata: { persona: resolution.personaKey },
    },
  });

  return NextResponse.json({ ok: true });
}
