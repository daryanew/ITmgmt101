// Temporary switch for PR #4. The bot's accept/decline handlers were written for
// its own response fields and for simple tasks. On this schema only shift
// assignments are answered, through lib/scheduling/response-service with signed,
// current details (docs/TELEGRAM_BOT_INTEGRATION_PROPOSAL.md). Until the bot is
// adapted, it answers nothing and offers no response buttons.
export const TELEGRAM_RESPONSES_ENABLED: boolean = false;

export const TELEGRAM_RESPONSES_DISABLED_MESSAGE =
  "Accepting and declining in Telegram is temporarily unavailable. Please use the IOSIS app.";
