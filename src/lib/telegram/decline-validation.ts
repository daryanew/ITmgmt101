
import {
  isDeclineReasonCode,
  type DeclineReasonCode,
} from "@/lib/telegram/decline-reasons";

export type DeclineValidationResult =
  | {
      ok: true;
      reasonCode: DeclineReasonCode;
      comment?: string;
    }
  | {
      ok: false;
      error: string;
    };

export function validateDeclineInput(
  reasonCode: string,
  comment?: string,
): DeclineValidationResult {
  if (!isDeclineReasonCode(reasonCode)) {
    return { ok: false, error: "Invalid decline reason." };
  }

  const normalizedComment = comment?.trim();

  if (reasonCode === "OTHER" && !normalizedComment) {
    return {
      ok: false,
      error: "Please provide a reason when selecting Other.",
    };
  }

  if (normalizedComment && normalizedComment.length > 500) {
    return {
      ok: false,
      error: "Comment must be 500 characters or fewer.",
    };
  }

  return {
    ok: true,
    reasonCode,
    ...(normalizedComment ? { comment: normalizedComment } : {}),
  };
}
