// Central list of professional specializations.
//
// - Stored in the database as stable codes (EmployeeProfile.specializations).
// - Labels can be renamed freely; codes must stay stable once used.
// - To add a specialization, add one line here (and run npm run verify:employees).
// - Specializations describe skills only. They are NOT authorization roles and
//   must never be used in permission checks.

export const SPECIALIZATIONS = [
  { code: "SOUND_ENGINEERING", label: "Sound Engineering" },
  { code: "LIGHTING_ENGINEERING", label: "Lighting Engineering" },
  { code: "VIDEO_PRODUCTION", label: "Video Production" },
  { code: "STAGE_SETUP", label: "Stage Setup" },
  { code: "EQUIPMENT_HANDLING", label: "Equipment Handling" },
  { code: "EVENT_COORDINATION", label: "Event Coordination" },
  { code: "RECORDING_STUDIO", label: "Recording & Studio" },
  { code: "GENERAL_TECHNICAL_SUPPORT", label: "General Technical Support" },
  { code: "OTHER", label: "Other" },
] as const;

export type SpecializationCode = (typeof SPECIALIZATIONS)[number]["code"];

export const SPECIALIZATION_CODES: readonly string[] = SPECIALIZATIONS.map((item) => item.code);

export function isSpecializationCode(value: unknown): value is SpecializationCode {
  return typeof value === "string" && SPECIALIZATION_CODES.includes(value);
}

/** Human-readable label; unknown (legacy) codes are shown as-is. */
export function specializationLabel(code: string): string {
  return SPECIALIZATIONS.find((item) => item.code === code)?.label ?? code;
}
