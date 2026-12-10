import { createHash, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

const STATE_COOKIE = "iosis_telegram_oauth_state";
const NONCE_COOKIE = "iosis_telegram_oauth_nonce";
const VERIFIER_COOKIE = "iosis_telegram_oauth_verifier";
const OAUTH_COOKIE_PATH = "/api/auth/telegram/callback";
const COOKIE_MAX_AGE_SECONDS = 10 * 60;

function isSecureCookie() {
  return process.env.NODE_ENV === "production" || process.env.SESSION_COOKIE_SECURE === "true";
}

function signInRedirect(request: NextRequest, error: string) {
  const destination = request.nextUrl.clone();
  destination.pathname = "/";
  destination.search = new URLSearchParams({ authError: error }).toString();
  return NextResponse.redirect(destination);
}

export async function GET(request: NextRequest) {
  const clientId = process.env.TELEGRAM_LOGIN_CLIENT_ID;
  const clientSecret = process.env.TELEGRAM_LOGIN_CLIENT_SECRET;
  const redirectUri = process.env.TELEGRAM_LOGIN_REDIRECT_URI;

  if (!clientId || !/^[1-9]\d*$/.test(clientId) || !clientSecret || !redirectUri) {
    return signInRedirect(request, "not-configured");
  }

  let callback: URL;
  try {
    callback = new URL(redirectUri);
  } catch {
    return signInRedirect(request, "not-configured");
  }

  if (
    callback.origin !== request.nextUrl.origin ||
    callback.pathname !== OAUTH_COOKIE_PATH ||
    callback.search.length > 0 ||
    callback.hash.length > 0 ||
    callback.username.length > 0 ||
    callback.password.length > 0 ||
    (callback.protocol !== "https:" &&
      !(callback.protocol === "http:" && callback.hostname === "localhost"))
  ) {
    return signInRedirect(request, "not-configured");
  }

  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorizeUrl = new URL("https://oauth.telegram.org/auth");
  authorizeUrl.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();

  const response = NextResponse.redirect(authorizeUrl);
  const cookieOptions = {
    httpOnly: true,
    secure: isSecureCookie(),
    sameSite: "lax" as const,
    path: OAUTH_COOKIE_PATH,
    maxAge: COOKIE_MAX_AGE_SECONDS,
  };
  response.cookies.set(STATE_COOKIE, state, cookieOptions);
  response.cookies.set(NONCE_COOKIE, nonce, cookieOptions);
  response.cookies.set(VERIFIER_COOKIE, verifier, cookieOptions);
  return response;
}
