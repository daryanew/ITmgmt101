// Expected database objects of the Event Management migration (007 in
// prisma/sql/scheduling). Used by verify-scheduling-sql.mjs (files),
// verify-db-scheduling.mjs (database) and rehearse-events.mjs.
//
// Plain data, no side effects, no secrets.

export const EVENT_ENUMS = {
  EventType: ["CORPORATE_EVENT", "CONCERT", "CONFERENCE", "PRIVATE_EVENT", "EXHIBITION", "OTHER"],
  EventStatus: ["DRAFT", "CONFIRMED", "IN_PROGRESS", "COMPLETED", "CANCELLED"],
};

export const EVENT_TABLES = ["Event"];
export const SHIFT_ADDED_COLUMN = "eventId";

export const EVENT_CHECKS = {
  Event: ["Event_name_chk", "Event_venue_chk", "Event_text_chk", "Event_interval_chk", "Event_version_chk", "Event_cancellation_chk"],
};

export const EVENT_FOREIGN_KEYS = [
  ["Shift", "Shift_eventId_fkey"],
  ["Event", "Event_managerId_fkey"],
  ["Event", "Event_createdById_fkey"],
  ["Event", "Event_cancelledById_fkey"],
];

export const EVENT_INDEXES = [
  ["Event", "Event_plannedStartAt_idx"],
  ["Event", "Event_status_plannedStartAt_idx"],
  ["Event", "Event_managerId_idx"],
  ["Event", "Event_createdById_idx"],
  ["Event", "Event_cancelledById_idx"],
  ["Shift", "Shift_eventId_startsAt_idx"],
];

export const EVENT_MIGRATION_FILES = ["007_event_schema_and_security.sql", "008_verify_events.sql"];
export const EVENT_ROLLBACK_FILE = "rollback/007_compensate_events.sql";
