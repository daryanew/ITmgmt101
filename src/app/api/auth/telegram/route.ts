import { NextResponse } from "next/server";
import { createSession } from "@/lib/auth/session";
import { TelegramAuthError, verifyTelegramInitData } from "@/lib/auth/telegram";
import { syncTelegramUsername } from "@/lib/auth/telegram-username";
import { prisma } from "@/lib/prisma";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  if (!body || typeof body !== "object" || !("initData" in body)) {
    return NextResponse.json({ error: "Telegram login data is required." }, { status: 400 });
  }

  const initData = (body as { initData: unknown }).initData;
  if (typeof initData !== "string" || initData.length === 0 || initData.length > 10_000) {
    return NextResponse.json({ error: "Telegram login data is invalid." }, { status: 400 });
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    console.error("TELEGRAM_BOT_TOKEN is not configured.");
    return NextResponse.json({ error: "Authentication is not configured." }, { status: 500 });
  }

  let identity;
  try {
    identity = verifyTelegramInitData(initData, botToken);
  } catch (error) {
    if (error instanceof TelegramAuthError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    throw error;
  }

  const user = await prisma.user.findUnique({
    where: { telegramId: identity.id },
  });

  if (!user || !user.isActive) {
    return NextResponse.json(
      { error: "Your Telegram account is not authorized. Ask a manager for access." },
      { status: 403 },
    );
  }

  await createSession(user.id);
  // Verified identity + active account: refresh only the public username. Never blocks sign-in.
  await syncTelegramUsername(prisma, user, identity.username);
  return NextResponse.json({ user: { id: user.id, displayName: user.displayName, role: user.role } });
}
