import { createHmac, timingSafeEqual } from "node:crypto";
import { readUsernameClaim } from "./telegram-username";

const MAX_AUTH_AGE_SECONDS = 60 * 60 * 24;
const MAX_FUTURE_SKEW_SECONDS = 60;

export type TelegramIdentity = {
  id: string;
  firstName: string;
  lastName?: string;
  username?: string;
};

export class TelegramAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramAuthError";
  }
}

export function verifyTelegramInitData(
  initData: string,
  botToken: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): TelegramIdentity {
  const params = new URLSearchParams(initData);
  const entries = [...params.entries()];

  if (
    entries.length === 0 ||
    !botToken ||
    new Set(entries.map(([key]) => key)).size !== entries.length
  ) {
    throw new TelegramAuthError("Invalid Telegram login data.");
  }

  const hash = params.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
    throw new TelegramAuthError("Invalid Telegram login data.");
  }

  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHash = createHmac("sha256", secretKey).update(dataCheckString).digest();
  const providedHash = Buffer.from(hash, "hex");

  if (
    providedHash.length !== expectedHash.length ||
    !timingSafeEqual(providedHash, expectedHash)
  ) {
    throw new TelegramAuthError("Invalid Telegram login data.");
  }

  const authDate = Number(params.get("auth_date"));
  const ageSeconds = nowSeconds - authDate;
  if (
    !Number.isInteger(authDate) ||
    ageSeconds < -MAX_FUTURE_SKEW_SECONDS ||
    ageSeconds > MAX_AUTH_AGE_SECONDS
  ) {
    throw new TelegramAuthError("Telegram login data has expired.");
  }

  let user: unknown;
  try {
    user = JSON.parse(params.get("user") ?? "");
  } catch {
    throw new TelegramAuthError("Invalid Telegram user data.");
  }

  if (!user || typeof user !== "object") {
    throw new TelegramAuthError("Invalid Telegram user data.");
  }

  const telegramUser = user as Record<string, unknown>;
  const rawId = telegramUser.id;
  const telegramId =
    typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === "string" && /^[1-9]\d*$/.test(rawId)
        ? rawId
        : null;

  if (
    !telegramId ||
    typeof telegramUser.first_name !== "string" ||
    telegramUser.first_name.trim().length === 0
  ) {
    throw new TelegramAuthError("Invalid Telegram user data.");
  }

  return {
    id: telegramId,
    firstName: telegramUser.first_name,
    ...(typeof telegramUser.last_name === "string" && { lastName: telegramUser.last_name }),
    username: readUsernameClaim(telegramUser, "username"),
  };
}
