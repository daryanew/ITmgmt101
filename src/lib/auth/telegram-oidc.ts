import { createRemoteJWKSet, jwtVerify } from "jose";
import { readUsernameClaim } from "./telegram-username";

const TELEGRAM_ISSUER = "https://oauth.telegram.org";
const TELEGRAM_JWKS = createRemoteJWKSet(
  new URL("https://oauth.telegram.org/.well-known/jwks.json"),
);

export type TelegramLoginProfile = {
  id: string;
  displayName: string;
  username?: string;
};

export async function verifyTelegramIdToken(
  idToken: string,
  clientId: string,
  expectedNonce: string,
): Promise<TelegramLoginProfile> {
  const { payload } = await jwtVerify(idToken, TELEGRAM_JWKS, {
    issuer: TELEGRAM_ISSUER,
    audience: clientId,
    algorithms: ["RS256"],
    clockTolerance: 60,
  });

  const issuedAt = payload.iat;
  const rawId = payload.id;
  const telegramId =
    typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === "string" && /^[1-9]\d*$/.test(rawId)
        ? rawId
        : null;
  const displayName =
    typeof payload.name === "string" && payload.name.trim()
      ? payload.name.trim()
      : typeof payload.given_name === "string" && payload.given_name.trim()
        ? payload.given_name.trim()
        : null;

  if (
    typeof payload.sub !== "string" ||
    payload.sub.length === 0 ||
    payload.nonce !== expectedNonce ||
    typeof issuedAt !== "number" ||
    issuedAt > Math.floor(Date.now() / 1000) + 60 ||
    !telegramId ||
    !displayName
  ) {
    throw new Error("Telegram identity token claims are invalid.");
  }

  return {
    id: telegramId,
    displayName,
    username: readUsernameClaim(payload, "preferred_username"),
  };
}
