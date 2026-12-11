import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createSession } from "@/lib/auth/session";
import { verifyTelegramIdToken } from "@/lib/auth/telegram-oidc";
import { syncTelegramUsername } from "@/lib/auth/telegram-username";
import { prisma } from "@/lib/prisma";

const STATE_COOKIE = "iosis_telegram_oauth_state";
const NONCE_COOKIE = "iosis_telegram_oauth_nonce";
const VERIFIER_COOKIE = "iosis_telegram_oauth_verifier";
const OAUTH_COOKIE_PATH = "/api/auth/telegram/callback";

function isSecureCookie() {
  return process.env.NODE_ENV === "production" || process.env.SESSION_COOKIE_SECURE === "true";
}

function clearOAuthCookies(response: NextResponse) {
  const options = {
    httpOnly: true,
    secure: isSecureCookie(),
    sameSite: "lax" as const,
    path: OAUTH_COOKIE_PATH,
    maxAge: 0,
  };
  response.cookies.set(STATE_COOKIE, "", options);
  response.cookies.set(NONCE_COOKIE, "", options);
  response.cookies.set(VERIFIER_COOKIE, "", options);
}

function signInRedirect(request: NextRequest, error: string) {
  const destination = request.nextUrl.clone();
  destination.pathname = "/";
  destination.search = new URLSearchParams({ authError: error }).toString();
  const response = NextResponse.redirect(destination);
  clearOAuthCookies(response);
  return response;
}

function matchesState(received: string, expected: string) {
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return (
    receivedBytes.length === expectedBytes.length &&
    timingSafeEqual(receivedBytes, expectedBytes)
  );
}

function isTokenResponse(value: unknown): value is { id_token: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "id_token" in value &&
    typeof value.id_token === "string"
  );
}

export async function GET(request: NextRequest) {
  const clientId = process.env.TELEGRAM_LOGIN_CLIENT_ID;
  const clientSecret = process.env.TELEGRAM_LOGIN_CLIENT_SECRET;
  const redirectUri = process.env.TELEGRAM_LOGIN_REDIRECT_URI;
  const code = request.nextUrl.searchParams.get("code");
  const receivedState = request.nextUrl.searchParams.get("state");
  const storedState = request.cookies.get(STATE_COOKIE)?.value;
  const nonce = request.cookies.get(NONCE_COOKIE)?.value;
  const verifier = request.cookies.get(VERIFIER_COOKIE)?.value;

  if (request.nextUrl.searchParams.has("error")) {
    return signInRedirect(request, "telegram");
  }

  if (
    !clientId ||
    !clientSecret ||
    !redirectUri ||
    !code ||
    !receivedState ||
    !storedState ||
    !nonce ||
    !verifier ||
    !matchesState(receivedState, storedState)
  ) {
    return signInRedirect(request, "telegram");
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch("https://oauth.telegram.org/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }),
      cache: "no-store",
    });
  } catch (error) {
    console.error("Telegram login token exchange failed.", error);
    return signInRedirect(request, "telegram");
  }

  if (!tokenResponse.ok) {
    console.error("Telegram login token exchange failed with status", tokenResponse.status);
    return signInRedirect(request, "telegram");
  }

  let tokenBody: unknown;
  try {
    tokenBody = await tokenResponse.json();
  } catch (error) {
    console.error("Telegram login returned invalid token JSON.", error);
    return signInRedirect(request, "telegram");
  }

  if (!isTokenResponse(tokenBody)) {
    console.error("Telegram login response did not contain an ID token.");
    return signInRedirect(request, "telegram");
  }

  let identity;
  try {
    identity = await verifyTelegramIdToken(tokenBody.id_token, clientId, nonce);
  } catch (error) {
    console.error("Telegram identity token verification failed.", error);
    return signInRedirect(request, "telegram");
  }

  const user = await prisma.user.findUnique({
    where: { telegramId: identity.id },
  });

  if (!user || !user.isActive) {
    return signInRedirect(request, "unauthorized");
  }

  await createSession(user.id);
  // Verified identity + active account: refresh only the public username. Never blocks sign-in.
  await syncTelegramUsername(prisma, user, identity.username);
  const destination = request.nextUrl.clone();
  destination.pathname = "/";
  destination.search = "";
  const response = NextResponse.redirect(destination);
  clearOAuthCookies(response);
  return response;
}
