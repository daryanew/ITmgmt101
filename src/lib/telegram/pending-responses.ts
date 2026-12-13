// Placeholder with the call shape the webhook was written for. It is never
// reached while TELEGRAM_RESPONSES_ENABLED is false, and it writes nothing.
// Replace it with lib/scheduling/response-service when the bot is adapted.
import type { AuthenticatedUser } from "@/lib/auth/authorize";
import type { DeclineReasonCode } from "@/lib/telegram/decline-reasons";

/* eslint-disable @typescript-eslint/no-unused-vars -- the parameters document the call shape */
export async function respondToAssignment(
  _actor: Pick<AuthenticatedUser, "id" | "role">,
  _assignmentId: string,
  _input: { response: "ACCEPTED" | "DECLINED"; reasonCode?: DeclineReasonCode; comment?: string },
): Promise<never> {
  throw new Error("Telegram responses are temporarily disabled.");
}
