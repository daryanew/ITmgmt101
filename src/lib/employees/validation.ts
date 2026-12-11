// Input validation for Employee Management. Pure functions (no database, no
// Next.js) so they can be unit-tested. Every input uses an explicit allowlist:
// unknown keys are rejected, never ignored.

import { SPECIALIZATIONS, isSpecializationCode, type SpecializationCode } from "./specializations";

export type FieldErrors = Record<string, string>;
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export const LIMITS = {
  displayName: 80,
  jobTitle: 80,
  phone: 32,
  managerNotes: 2000,
  search: 80,
} as const;

/** The only fields a manager may change through the profile operation. */
export const PROFILE_UPDATE_FIELDS = ["displayName", "jobTitle", "specializations", "phone", "managerNotes"] as const;
type ProfileField = (typeof PROFILE_UPDATE_FIELDS)[number];

export type EmployeeProfileUpdate = {
  displayName?: string;
  jobTitle?: string | null;
  specializations?: SpecializationCode[];
  phone?: string | null;
  managerNotes?: string | null;
};

// Control characters (tab/newline are allowed only in managerNotes).
const SINGLE_LINE_FORBIDDEN = /[\u0000-\u001F\u007F]/;
const MULTI_LINE_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const PHONE_PATTERN = /^[+0-9()\- ]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalText(
  value: unknown,
  field: string,
  maxLength: number,
  errors: FieldErrors,
  { multiline = false } = {},
): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") {
    errors[field] = "Must be text.";
    return undefined;
  }
  const text = multiline ? value.replace(/\r\n/g, "\n").trim() : value.trim();
  if (text.length === 0) return null;
  if (text.length > maxLength) {
    errors[field] = `Must be at most ${maxLength} characters.`;
    return undefined;
  }
  if ((multiline ? MULTI_LINE_FORBIDDEN : SINGLE_LINE_FORBIDDEN).test(text)) {
    errors[field] = "Contains characters that are not allowed.";
    return undefined;
  }
  return text;
}

/** Validates a PATCH /api/employees/[userId] body. */
export function parseProfileUpdate(body: unknown): ValidationResult<EmployeeProfileUpdate> {
  if (!isPlainObject(body)) {
    return { ok: false, errors: { body: "Request body must be a JSON object." } };
  }

  const errors: FieldErrors = {};
  const keys = Object.keys(body);
  for (const key of keys) {
    if (!(PROFILE_UPDATE_FIELDS as readonly string[]).includes(key)) {
      errors[key] = "This field cannot be changed here.";
    }
  }
  if (keys.length === 0) {
    errors.body = "No changes were provided.";
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const value: EmployeeProfileUpdate = {};
  const has = (field: ProfileField) => Object.prototype.hasOwnProperty.call(body, field);

  if (has("displayName")) {
    const name = optionalText(body.displayName, "displayName", LIMITS.displayName, errors);
    if (name === null) errors.displayName = "Name is required.";
    else if (name !== undefined) value.displayName = name;
  }
  if (has("jobTitle")) {
    const jobTitle = optionalText(body.jobTitle, "jobTitle", LIMITS.jobTitle, errors);
    if (jobTitle !== undefined) value.jobTitle = jobTitle;
  }
  if (has("phone")) {
    const phone = optionalText(body.phone, "phone", LIMITS.phone, errors);
    if (phone && (!PHONE_PATTERN.test(phone) || !/\d/.test(phone))) {
      errors.phone = "Use digits, spaces and + ( ) - only.";
    } else if (phone !== undefined) {
      value.phone = phone;
    }
  }
  if (has("managerNotes")) {
    const notes = optionalText(body.managerNotes, "managerNotes", LIMITS.managerNotes, errors, { multiline: true });
    if (notes !== undefined) value.managerNotes = notes;
  }
  if (has("specializations")) {
    const list = body.specializations;
    if (!Array.isArray(list)) {
      errors.specializations = "Must be a list.";
    } else if (list.length > SPECIALIZATIONS.length) {
      errors.specializations = "Too many specializations.";
    } else if (!list.every(isSpecializationCode)) {
      errors.specializations = "Contains an unknown specialization.";
    } else if (new Set(list).size !== list.length) {
      errors.specializations = "Contains duplicates.";
    } else {
      value.specializations = [...list];
    }
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}

/** Numeric Telegram user ID (usernames are not unique and are never accepted here). */
export const TELEGRAM_ID_PATTERN = /^[1-9]\d{0,19}$/;

/** The only fields accepted when a manager registers a new employee. */
export const REGISTRATION_FIELDS = ["displayName", "telegramId"] as const;

export type EmployeeRegistration = { displayName: string; telegramId: string };

/**
 * Validates POST /api/employees and POST /api/team bodies. Registration always
 * creates a WORKER: role, status and every other key are rejected.
 */
export function parseEmployeeRegistration(body: unknown): ValidationResult<EmployeeRegistration> {
  if (!isPlainObject(body)) {
    return { ok: false, errors: { body: "Request body must be a JSON object." } };
  }
  const errors: FieldErrors = {};
  for (const key of Object.keys(body)) {
    if (!(REGISTRATION_FIELDS as readonly string[]).includes(key)) {
      errors[key] = "This field cannot be set during registration.";
    }
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const name = optionalText(body.displayName ?? null, "displayName", LIMITS.displayName, errors);
  if (name === null) errors.displayName = "Name is required.";

  const telegramId = typeof body.telegramId === "string" ? body.telegramId.trim() : "";
  if (!TELEGRAM_ID_PATTERN.test(telegramId)) {
    errors.telegramId = "Enter a valid numeric Telegram user ID.";
  }

  if (Object.keys(errors).length > 0 || typeof name !== "string") return { ok: false, errors };
  return { ok: true, value: { displayName: name, telegramId } };
}

/** Shows only the last four characters of a Telegram ID, e.g. "•••• 4821". */
export function maskTelegramId(telegramId: string): string {
  return `•••• ${telegramId.slice(-4)}`;
}

/** Validates a POST /api/employees/[userId]/status body: exactly { isActive: boolean }. */
export function parseStatusUpdate(body: unknown): ValidationResult<{ isActive: boolean }> {
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || typeof body.isActive !== "boolean") {
    return { ok: false, errors: { isActive: "Send exactly { \"isActive\": true | false }." } };
  }
  return { ok: true, value: { isActive: body.isActive } };
}

export type DirectoryFilters = {
  q: string | null;
  role: "MANAGER" | "WORKER" | null;
  status: "active" | "inactive" | "all";
  specialization: SpecializationCode | null;
  cursor: string | null;
};

export const DEFAULT_DIRECTORY_FILTERS: DirectoryFilters = {
  q: null,
  role: null,
  status: "active",
  specialization: null,
  cursor: null,
};

const DIRECTORY_KEYS = ["q", "role", "status", "specialization", "cursor"] as const;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

type QueryInput = URLSearchParams | Record<string, string | string[] | undefined>;

function readQuery(input: QueryInput, key: string): { value: string | undefined; multiple: boolean } {
  if (input instanceof URLSearchParams) {
    const all = input.getAll(key);
    return { value: all[0], multiple: all.length > 1 };
  }
  const raw = input[key];
  if (Array.isArray(raw)) return { value: raw[0], multiple: raw.length > 1 };
  return { value: raw, multiple: false };
}

/**
 * Validates directory query parameters. With `strict` (API), unknown keys are
 * rejected; pages pass `strict: false` and simply ignore unknown keys.
 */
export function parseDirectoryFilters(input: QueryInput, { strict }: { strict: boolean }): ValidationResult<DirectoryFilters> {
  const errors: FieldErrors = {};
  const keys = input instanceof URLSearchParams ? [...new Set(input.keys())] : Object.keys(input);
  if (strict) {
    for (const key of keys) {
      if (!(DIRECTORY_KEYS as readonly string[]).includes(key)) errors[key] = "Unknown parameter.";
    }
  }

  const filters: DirectoryFilters = { ...DEFAULT_DIRECTORY_FILTERS };
  for (const key of DIRECTORY_KEYS) {
    const { value, multiple } = readQuery(input, key);
    if (multiple) {
      errors[key] = "Use this parameter once.";
      continue;
    }
    const text = value?.trim() ?? "";
    if (text === "" || text === "all") {
      if (key === "status" && text === "all") filters.status = "all";
      continue;
    }
    switch (key) {
      case "q":
        if (text.length > LIMITS.search || SINGLE_LINE_FORBIDDEN.test(text)) errors.q = "Search text is too long or invalid.";
        else filters.q = text;
        break;
      case "role":
        if (text === "MANAGER" || text === "WORKER") filters.role = text;
        else errors.role = "Unknown role.";
        break;
      case "status":
        if (text === "active" || text === "inactive") filters.status = text;
        else errors.status = "Unknown status.";
        break;
      case "specialization":
        if (isSpecializationCode(text)) filters.specialization = text;
        else errors.specialization = "Unknown specialization.";
        break;
      case "cursor":
        if (ID_PATTERN.test(text)) filters.cursor = text;
        else errors.cursor = "Invalid cursor.";
        break;
    }
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value: filters };
}

/**
 * Search text to match against User.username, which is stored without "@".
 * "@aziza" and "aziza" both match; a lone "@" does not search usernames.
 */
export function usernameSearchTerm(q: string): string | null {
  const term = q.trim().replace(/^@/, "");
  return term.length > 0 ? term : null;
}

/** Route parameter check for user IDs (cuid-like). */
export function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}
