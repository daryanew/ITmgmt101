import { DECLINE_REASONS } from "@/lib/telegram/decline-reasons";
import { createDeclineReasonCallbackData } from "@/lib/telegram/callbacks";
import type { AssignmentSnapshot } from "@/lib/telegram/assignment-snapshot";

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TelegramInlineKeyboard {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export function buildDeclineReasonKeyboard(
  snapshot: AssignmentSnapshot,
): TelegramInlineKeyboard {
  const buttons: TelegramInlineKeyboardButton[] = DECLINE_REASONS.map(
    (reason) => ({
      text: reason.label,
      callback_data: createDeclineReasonCallbackData(snapshot, reason.code),
    }),
  );

  const rows: TelegramInlineKeyboardButton[][] = [];

  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }

  return { inline_keyboard: rows };
}
