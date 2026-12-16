import assert from "node:assert/strict";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { parseEquipmentAllocation } = await import(
  pathToFileURL(path.join(ROOT, "src/lib/equipment/validation.ts")).href
);
const base = {
  eventId: "event_123",
  equipmentId: "equipment_123",
  responsibleUserId: "worker_123",
  reservedFrom: "2036-06-01T10:00:00Z",
  reservedUntil: "2036-06-01T14:00:00+00:00",
};
const results = [];
function check(name, condition) {
  assert.ok(condition, name);
  results.push(name);
  console.log(`PASS ${name}`);
}

const valid = parseEquipmentAllocation(base);
check("valid zoned reservation parses as one unit", valid.ok && valid.value.quantity === 1);
check("missing optional responsible user is allowed", parseEquipmentAllocation({ ...base, responsibleUserId: null }).ok);
check("zero allocation quantity is rejected", !parseEquipmentAllocation({ ...base, quantity: 0 }).ok);
check("quantity above one is rejected", !parseEquipmentAllocation({ ...base, quantity: 2 }).ok);
check("invalid or reversed reservation interval is rejected", !parseEquipmentAllocation({ ...base, reservedFrom: "2036-06-01T14:00:00Z" }).ok);
check("timezone-free date is rejected", !parseEquipmentAllocation({ ...base, reservedUntil: "2036-06-01T14:00:00" }).ok);
check("invalid calendar date is rejected", !parseEquipmentAllocation({ ...base, reservedFrom: "2036-02-31T10:00:00Z" }).ok);
check("unapproved input fields are rejected", !parseEquipmentAllocation({ ...base, status: "CHECKED_OUT" }).ok);

console.log(`\n${results.length} equipment allocation validation checks passed.`);
