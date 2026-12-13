
export const DECLINE_REASONS = [
  {
    code: "SCHEDULE_CONFLICT",
    label: "Schedule conflict",
  },
  {
    code: "ILLNESS",
    label: "Illness",
  },
  {
    code: "PERSONAL",
    label: "Personal reason",
  },
  {
    code: "LACKS_SKILL",
    label: "I don't have the required skill",
  },
  {
    code: "TRAVEL",
    label: "Travel problem",
  },
  {
    code: "OTHER",
    label: "Other",
  },
] as const;

export type DeclineReasonCode =
  (typeof DECLINE_REASONS)[number]["code"];

export function isDeclineReasonCode(
  value: string,
): value is DeclineReasonCode {
  return DECLINE_REASONS.some((reason) => reason.code === value);
}

export function getDeclineReasonLabel(
  code: DeclineReasonCode,
): string {
  return (
    DECLINE_REASONS.find((reason) => reason.code === code)?.label ??
    code
  );
}
