import type {
  EquipmentCategory,
  EquipmentCondition,
  EquipmentDamageSeverity,
  EquipmentStatus,
} from "@prisma/client";

export type FieldErrors = Record<string, string>;
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SINGLE_LINE_FORBIDDEN = /[\u0000-\u001F\u007F]/;
const MULTI_LINE_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

const categories = ["SOUND", "LIGHTING", "VIDEO", "STAGE"] as const satisfies readonly EquipmentCategory[];
const conditions = ["GOOD", "FAIR", "NEEDS_REPAIR"] as const satisfies readonly EquipmentCondition[];
const statuses = ["AVAILABLE", "IN_USE", "MAINTENANCE"] as const satisfies readonly EquipmentStatus[];
const severities = ["MINOR", "MODERATE", "SEVERE"] as const satisfies readonly EquipmentDamageSeverity[];

const REGISTRATION_FIELDS = [
  "name",
  "category",
  "brand",
  "model",
  "serialNumber",
  "condition",
  "status",
  "currentLocation",
] as const;
const BATCH_FIELDS = ["type", "equipmentIds", "holderId", "locationId", "condition", "notes"] as const;
const ALLOCATION_FIELDS = ["eventId", "equipmentId", "responsibleUserId", "quantity", "reservedFrom", "reservedUntil", "notes"] as const;

export type EquipmentRegistrationInput = {
  name: string;
  category: EquipmentCategory;
  brand: string;
  model: string;
  serialNumber: string | null;
  condition: EquipmentCondition;
  status: EquipmentStatus;
  locationName: string;
};

export type EquipmentAllocationInput = {
  eventId: string;
  equipmentId: string;
  responsibleUserId: string | null;
  quantity: 1;
  reservedFrom: Date;
  reservedUntil: Date;
  notes: string | null;
};

export type EquipmentBatchOperation =
  | { type: "CHECKOUT"; equipmentIds: string[]; holderId?: string; locationId?: string; notes?: string | null }
  | {
      type: "CHECKIN";
      equipmentIds: string[];
      locationId?: string | null;
      condition?: EquipmentCondition;
      notes?: string | null;
    }
  | {
      type: "TRANSFER";
      equipmentIds: string[];
      holderId?: string | null;
      locationId?: string | null;
      notes?: string | null;
    };

export type EquipmentDamageInput = {
  description: string;
  severity: EquipmentDamageSeverity;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDateTime(value: unknown): Date | null {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  ) {
    return null;
  }
  const date = new Date(value);
  const calendarDate = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (
    Number.isNaN(date.getTime()) ||
    Number.isNaN(calendarDate.getTime()) ||
    calendarDate.toISOString().slice(0, 10) !== value.slice(0, 10)
  ) {
    return null;
  }
  return date;
}

function isEnumValue<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isValidId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function parseNotes(value: unknown, errors: FieldErrors): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    errors.notes = "Notes must be text.";
    return undefined;
  }
  const notes = value.replace(/\r\n/g, "\n").trim();
  if (notes.length > 2000) errors.notes = "Notes must be at most 2000 characters.";
  else if (MULTI_LINE_FORBIDDEN.test(notes)) errors.notes = "Notes contain characters that are not allowed.";
  return notes || null;
}

function rejectUnknownFields(body: Record<string, unknown>, fields: readonly string[], errors: FieldErrors) {
  for (const key of Object.keys(body)) {
    if (!(fields as readonly string[]).includes(key)) errors[key] = "This field cannot be set here.";
  }
}

/** Validates equipment registration data before it reaches Prisma. */
export function parseEquipmentRegistration(body: unknown): ValidationResult<EquipmentRegistrationInput> {
  if (!isPlainObject(body)) return { ok: false, errors: { body: "Request body must be a JSON object." } };
  const errors: FieldErrors = {};
  rejectUnknownFields(body, REGISTRATION_FIELDS, errors);

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const brand = typeof body.brand === "string" ? body.brand.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const locationName = typeof body.currentLocation === "string" ? body.currentLocation.trim() : "";
  if (!name || name.length > 120 || SINGLE_LINE_FORBIDDEN.test(name)) errors.name = "Enter a valid equipment name (up to 120 characters).";
  if (!brand || brand.length > 80 || SINGLE_LINE_FORBIDDEN.test(brand)) errors.brand = "Enter a valid brand (up to 80 characters).";
  if (!model || model.length > 80 || SINGLE_LINE_FORBIDDEN.test(model)) errors.model = "Enter a valid model (up to 80 characters).";
  if (!locationName || locationName.length > 120 || SINGLE_LINE_FORBIDDEN.test(locationName)) {
    errors.currentLocation = "Enter a valid location (up to 120 characters).";
  }
  if (!isEnumValue(body.category, categories)) errors.category = "Choose a valid equipment category.";
  if (!isEnumValue(body.condition, conditions)) errors.condition = "Choose a valid equipment condition.";
  if (!isEnumValue(body.status, statuses)) errors.status = "Choose a valid equipment status.";

  let serialNumber: string | null = null;
  if (body.serialNumber !== undefined && body.serialNumber !== null && body.serialNumber !== "") {
    if (typeof body.serialNumber !== "string") errors.serialNumber = "Serial number must be text.";
    else {
      serialNumber = body.serialNumber.trim() || null;
      if (serialNumber && (serialNumber.length > 100 || SINGLE_LINE_FORBIDDEN.test(serialNumber))) {
        errors.serialNumber = "Enter a valid serial number (up to 100 characters).";
      }
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      category: body.category as EquipmentCategory,
      brand,
      model,
      serialNumber,
      condition: body.condition as EquipmentCondition,
      status: body.status as EquipmentStatus,
      locationName,
    },
  };
}

/** Validates a manager's reservation of one physical equipment row. */
export function parseEquipmentAllocation(body: unknown): ValidationResult<EquipmentAllocationInput> {
  if (!isPlainObject(body)) return { ok: false, errors: { body: "Request body must be a JSON object." } };
  const errors: FieldErrors = {};
  rejectUnknownFields(body, ALLOCATION_FIELDS, errors);

  if (!isValidId(body.eventId)) errors.eventId = "Choose a valid event.";
  if (!isValidId(body.equipmentId)) errors.equipmentId = "Choose a valid equipment item.";
  let responsibleUserId: string | null = null;
  if (body.responsibleUserId !== undefined && body.responsibleUserId !== null) {
    if (!isValidId(body.responsibleUserId)) errors.responsibleUserId = "Choose a valid employee.";
    else responsibleUserId = body.responsibleUserId;
  }
  if (body.quantity !== undefined && body.quantity !== 1) errors.quantity = "Each equipment row represents one physical unit.";
  const reservedFrom = parseDateTime(body.reservedFrom);
  const reservedUntil = parseDateTime(body.reservedUntil);
  if (!reservedFrom) errors.reservedFrom = "Provide a valid reservation start date and time with a timezone.";
  if (!reservedUntil) errors.reservedUntil = "Provide a valid reservation end date and time with a timezone.";
  if (reservedFrom && reservedUntil && reservedUntil <= reservedFrom) {
    errors.reservedUntil = "Reservation end must be after its start.";
  }

  const notes = parseNotes(body.notes, errors);
  if (Object.keys(errors).length > 0 || !reservedFrom || !reservedUntil) return { ok: false, errors };
  return {
    ok: true,
    value: {
      eventId: body.eventId as string,
      equipmentId: body.equipmentId as string,
      responsibleUserId,
      quantity: 1,
      reservedFrom,
      reservedUntil,
      notes: notes ?? null,
    },
  };
}

/** Validates batch commands. Identifiers may be either Prisma IDs or inventory numbers (QR payloads). */
export function parseEquipmentBatchOperation(body: unknown): ValidationResult<EquipmentBatchOperation> {
  if (!isPlainObject(body)) return { ok: false, errors: { body: "Request body must be a JSON object." } };
  const errors: FieldErrors = {};
  rejectUnknownFields(body, BATCH_FIELDS, errors);

  if (body.type !== "CHECKOUT" && body.type !== "CHECKIN" && body.type !== "TRANSFER") {
    errors.type = "Choose a valid equipment operation.";
  }

  const equipmentIds = body.equipmentIds;
  if (
    !Array.isArray(equipmentIds) ||
    equipmentIds.length < 1 ||
    equipmentIds.length > 100 ||
    !equipmentIds.every(isValidId)
  ) {
    errors.equipmentIds = "Select between 1 and 100 valid equipment items.";
  } else if (new Set(equipmentIds).size !== equipmentIds.length) {
    errors.equipmentIds = "An equipment item can only appear once in a batch.";
  }

  for (const field of ["holderId", "locationId"] as const) {
    const value = body[field];
    if (value !== undefined && value !== null && !isValidId(value)) errors[field] = `Choose a valid ${field === "holderId" ? "employee" : "location"}.`;
  }

  if (body.type === "CHECKOUT" && body.holderId === null) errors.holderId = "Choose an employee or omit this field.";
  if (body.type === "CHECKOUT" && body.locationId === null) errors.locationId = "Choose a location or omit this field.";
  if (body.type === "CHECKIN" && body.holderId !== undefined) errors.holderId = "This operation cannot change the holder.";
  if (body.type === "TRANSFER" && body.holderId === undefined && body.locationId === undefined) {
    errors.destination = "Choose a new holder, location, or both.";
  }
  if (body.type === "TRANSFER" && body.condition !== undefined) errors.condition = "A transfer cannot change equipment condition.";
  if (body.type === "CHECKOUT" && body.condition !== undefined) errors.condition = "A checkout cannot change equipment condition.";
  if (body.condition !== undefined && !isEnumValue(body.condition, conditions)) errors.condition = "Choose a valid equipment condition.";

  const notes = parseNotes(body.notes, errors);
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const common = {
    equipmentIds: equipmentIds as string[],
    ...(notes !== undefined ? { notes } : {}),
  };
  if (body.type === "CHECKOUT") {
    return {
      ok: true,
      value: {
        ...common,
        type: "CHECKOUT",
        ...(body.holderId !== undefined ? { holderId: body.holderId as string } : {}),
        ...(body.locationId !== undefined ? { locationId: body.locationId as string } : {}),
      },
    };
  }
  if (body.type === "CHECKIN") {
    return {
      ok: true,
      value: {
        ...common,
        type: "CHECKIN",
        ...(body.locationId !== undefined ? { locationId: body.locationId as string | null } : {}),
        ...(body.condition !== undefined ? { condition: body.condition as EquipmentCondition } : {}),
      },
    };
  }
  return {
    ok: true,
    value: {
      ...common,
      type: "TRANSFER",
      ...(body.holderId !== undefined ? { holderId: body.holderId as string | null } : {}),
      ...(body.locationId !== undefined ? { locationId: body.locationId as string | null } : {}),
    },
  };
}

export function parseEquipmentDamage(body: unknown): ValidationResult<EquipmentDamageInput> {
  if (!isPlainObject(body)) return { ok: false, errors: { body: "Request body must be a JSON object." } };
  const errors: FieldErrors = {};
  rejectUnknownFields(body, ["description", "severity"], errors);
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (!description || description.length > 2000 || MULTI_LINE_FORBIDDEN.test(description)) {
    errors.description = "Enter a valid damage description (up to 2000 characters).";
  }
  if (!isEnumValue(body.severity, severities)) errors.severity = "Choose a valid damage severity.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { description, severity: body.severity as EquipmentDamageSeverity } };
}
