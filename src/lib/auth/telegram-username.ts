// Keeps User.username in step with the public Telegram username after a
// successful, verified Telegram sign-in.
//
// Rules:
//  - Only data from a verified identity (signed initData / verified ID token)
//    may be passed in; the callers run this after verification and after the
//    active-account check.
//  - Only the `username` column is ever written. telegramId, displayName, role
//    and isActive are never touched.
//  - A username is only set or changed, never erased. Neither Telegram
//    protocol has an explicit "this user has no username" signal: the Mini App
//    `user.username` field is optional and simply omitted, and OpenID Connect
//    (Core 1.0, section 5.3.2) says a claim without a value should be omitted,
//    not sent as null or "". An omitted, null, empty or malformed claim is
//    therefore treated as "unknown" and the stored value is kept.
//  - A failed update never blocks sign-in and never logs the username or the
//    Telegram ID.
//
// This file has no imports so it can be unit-tested directly with Node.

/** Telegram public usernames: start with a letter; letters, digits and "_"; 4-32 characters. */
const TELEGRAM_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

/**
 * Reads an optional username claim from a verified Telegram payload.
 * Returns the username (without a leading "@") or `undefined` when the claim
 * is absent, empty, null or malformed (= unknown, keep what is stored).
 */
export function readUsernameClaim(source: Record<string, unknown>, key: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return undefined;
  const raw = source[key];
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().replace(/^@/, "");
  return TELEGRAM_USERNAME_PATTERN.test(value) ? value : undefined;
}

/** Decides whether User.username must change. Returns null when no write is needed. */
export function usernameUpdate(current: string | null, claim: string | undefined): { username: string } | null {
  if (claim === undefined || claim === current) return null;
  return { username: claim };
}

type UsernameWriter = {
  user: {
    update(args: { where: { id: string }; data: { username: string } }): PromiseLike<unknown>;
  };
};

/**
 * Updates only User.username when the verified claim differs from the stored
 * value. Never throws: a failure is logged without personal data and sign-in
 * continues. Returns whether a write was made.
 */
export async function syncTelegramUsername(
  db: UsernameWriter,
  user: { id: string; username: string | null },
  claim: string | undefined,
): Promise<boolean> {
  const update = usernameUpdate(user.username, claim);
  if (!update) return false;
  try {
    await db.user.update({ where: { id: user.id }, data: { username: update.username } });
    return true;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unknown";
    console.error(`Telegram username sync failed (code ${code}); sign-in continues.`);
    return false;
  }
}
