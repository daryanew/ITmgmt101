// Automated checks for src/lib/auth/permissions.ts (no server, no database).
//
// Run with: npm run verify:permissions   (PowerShell: npm.cmd run verify:permissions)
// Requires Node.js 22.18+ (imports the TypeScript file directly).

import {
  ALL_PERMISSIONS,
  MANAGEMENT_PERMISSIONS,
  OWN_PERMISSIONS,
  RECORD_ACCESS,
  ROLE_PERMISSIONS,
  canAccessRecord,
  hasPermission,
  parseRole,
  permissionsForRole,
} from "../src/lib/auth/permissions.ts";

const results = [];
function check(name, condition, detail = "") {
  results.push({ ok: Boolean(condition), name, detail });
}

const manager1 = { id: "user-manager-1", role: "MANAGER" };
const manager2 = { id: "user-manager-2", role: "MANAGER" };
const worker = { id: "user-worker-7", role: "WORKER" };
const otherWorkerId = "user-worker-8";

// --- Roles and deny-by-default
check("parseRole: MANAGER", parseRole("MANAGER") === "MANAGER");
check("parseRole: WORKER", parseRole("WORKER") === "WORKER");
for (const unknown of ["DIRECTOR", "ADMIN", "manager", "worker", "", " MANAGER", null, undefined, 1, {}]) {
  const label = JSON.stringify(unknown) ?? String(unknown);
  check(`unknown role ${label}: parseRole -> null`, parseRole(unknown) === null);
  check(`unknown role ${label}: no permissions at all`, ALL_PERMISSIONS.every((p) => !hasPermission(unknown, p)));
  check(`unknown role ${label}: no worker access`, !hasPermission(unknown, "assignments.view_own"));
  check(`unknown role ${label}: no record access`, !canAccessRecord({ id: "x", role: unknown }, "assignment", "read", "x"));
}
check("unknown permission name is denied", !hasPermission("MANAGER", "everything.manage"));
check("permissionsForRole(unknown) is empty", permissionsForRole("DIRECTOR").length === 0);

// --- Required permissions exist
for (const permission of ["assignments.respond_own", "equipment.transact_own", "workload.view_own", "employees.manage", "audit.view"]) {
  check(`permission exists: ${permission}`, ALL_PERMISSIONS.includes(permission));
}
check("no duplicate permission names", new Set(ALL_PERMISSIONS).size === ALL_PERMISSIONS.length);

// --- Manager
for (const permission of MANAGEMENT_PERMISSIONS) {
  check(`MANAGER has ${permission}`, hasPermission("MANAGER", permission));
}
check("MANAGER has workload.view_own", hasPermission("MANAGER", "workload.view_own"));
check("MANAGER has employees.manage", hasPermission("MANAGER", "employees.manage"));
check("MANAGER has audit.view", hasPermission("MANAGER", "audit.view"));
check("MANAGER cannot respond to assignments as assignee", !hasPermission("MANAGER", "assignments.respond_own"));

// --- Worker
for (const permission of MANAGEMENT_PERMISSIONS) {
  check(`WORKER cannot ${permission}`, !hasPermission("WORKER", permission));
}
for (const permission of OWN_PERMISSIONS) {
  check(`WORKER has ${permission}`, hasPermission("WORKER", permission));
}
check(
  "WORKER permissions are only *_own",
  [...ROLE_PERMISSIONS.WORKER].every((permission) => /_own$/.test(permission)),
);

// --- Read is not write
check("view_all does not imply manage (assignments)", RECORD_ACCESS.assignment.read.any !== RECORD_ACCESS.assignment.manage.any);
for (const [resource, actions] of Object.entries(RECORD_ACCESS)) {
  if ("read" in actions && "manage" in actions) {
    check(
      `${resource}: read and manage use different permissions`,
      actions.read.any !== actions.manage.any && actions.read.own !== actions.manage.own,
    );
  }
}
check("WORKER can read own assignment", canAccessRecord(worker, "assignment", "read", worker.id));
check("WORKER cannot manage own assignment", !canAccessRecord(worker, "assignment", "manage", worker.id));
check("WORKER can read own work completion", canAccessRecord(worker, "workCompletion", "read", worker.id));
check("WORKER cannot manage (approve) own work completion", !canAccessRecord(worker, "workCompletion", "manage", worker.id));
check("WORKER can read own schedule", canAccessRecord(worker, "schedule", "read", worker.id));
check("WORKER cannot change own schedule", !canAccessRecord(worker, "schedule", "manage", worker.id));
check("WORKER transacts own equipment", canAccessRecord(worker, "equipment", "transact", worker.id));
check("WORKER cannot transact another worker's equipment", !canAccessRecord(worker, "equipment", "transact", otherWorkerId));
check("WORKER cannot transact equipment without an owner", !canAccessRecord(worker, "equipment", "transact", null));
check("MANAGER transacts any equipment", canAccessRecord(manager1, "equipment", "transact", otherWorkerId));
check("MANAGER can transact unallocated equipment", canAccessRecord(manager1, "equipment", "transact", null));
check("WORKER has equipment.transact_own", hasPermission("WORKER", "equipment.transact_own"));
check("MANAGER uses equipment.manage, not equipment.transact_own", !hasPermission("MANAGER", "equipment.transact_own"));

// --- Ownership (owner comes from the database record)
for (const resource of Object.keys(RECORD_ACCESS)) {
  check(`WORKER reads own ${resource}`, canAccessRecord(worker, resource, "read", worker.id));
  check(`WORKER cannot read another worker's ${resource}`, !canAccessRecord(worker, resource, "read", otherWorkerId));
  check(`WORKER cannot read ${resource} without owner`, !canAccessRecord(worker, resource, "read", null));
  check(`WORKER cannot read ${resource} with empty owner`, !canAccessRecord(worker, resource, "read", ""));
  check(`WORKER cannot manage another worker's ${resource}`, !canAccessRecord(worker, resource, "manage", otherWorkerId));
}
check("WORKER responds to own assignment", canAccessRecord(worker, "assignment", "respond", worker.id));
check("WORKER cannot respond to another worker's assignment", !canAccessRecord(worker, "assignment", "respond", otherWorkerId));
check("WORKER submits own work completion", canAccessRecord(worker, "workCompletion", "submit", worker.id));
check("WORKER cannot submit another worker's work completion", !canAccessRecord(worker, "workCompletion", "submit", otherWorkerId));
check("unknown action is denied", !canAccessRecord(manager1, "assignment", "delete_everything", otherWorkerId));

// --- Employee profiles
check("permission exists: employees.view_own", ALL_PERMISSIONS.includes("employees.view_own"));
check("WORKER has employees.view_own", hasPermission("WORKER", "employees.view_own"));
check("MANAGER has employees.view_own", hasPermission("MANAGER", "employees.view_own"));
check("WORKER cannot employees.view (directory)", !hasPermission("WORKER", "employees.view"));
check("WORKER cannot employees.manage", !hasPermission("WORKER", "employees.manage"));
check("WORKER reads own employee profile", canAccessRecord(worker, "employeeProfile", "read", worker.id));
check("WORKER cannot read another employee profile", !canAccessRecord(worker, "employeeProfile", "read", otherWorkerId));
check("WORKER cannot read a manager's profile", !canAccessRecord(worker, "employeeProfile", "read", manager1.id));
check("WORKER cannot manage own employee profile", !canAccessRecord(worker, "employeeProfile", "manage", worker.id));
check("MANAGER reads any employee profile", canAccessRecord(manager1, "employeeProfile", "read", otherWorkerId));
check("MANAGER manages another manager's profile", canAccessRecord(manager1, "employeeProfile", "manage", manager2.id));
check("unknown role cannot read own employee profile", !canAccessRecord({ id: "x", role: "DIRECTOR" }, "employeeProfile", "read", "x"));
for (const specialization of ["SOUND_ENGINEERING", "LIGHTING_ENGINEERING", "OTHER", "Sound Engineering"]) {
  check(`specialization ${specialization} is not a role`, parseRole(specialization) === null);
  check(`specialization ${specialization} is not a permission`, !ALL_PERMISSIONS.includes(specialization));
}

// --- Assignment progress status and account administration (unified workflow)
check("assignment.updateStatus rule exists", Boolean(RECORD_ACCESS.assignment.updateStatus));
check("WORKER updates status of own assignment", canAccessRecord(worker, "assignment", "updateStatus", worker.id));
check("WORKER cannot update another worker's assignment status", !canAccessRecord(worker, "assignment", "updateStatus", otherWorkerId));
check("WORKER cannot update status without owner", !canAccessRecord(worker, "assignment", "updateStatus", null));
check("MANAGER updates status of any assignment", canAccessRecord(manager1, "assignment", "updateStatus", otherWorkerId));
check("MANAGER updates status of an assignment created by another manager", canAccessRecord(manager2, "assignment", "updateStatus", otherWorkerId));
for (const unknown of ["DIRECTOR", "", null, "worker"]) {
  const label = JSON.stringify(unknown);
  check(`unknown role ${label} cannot update assignment status (even own)`, !canAccessRecord({ id: "x", role: unknown }, "assignment", "updateStatus", "x"));
  check(`unknown role ${label} cannot list assignments`, !hasPermission(unknown, "assignments.view_all") && !hasPermission(unknown, "assignments.view_own"));
}
check("WORKER cannot create assignments (assignments.manage)", !hasPermission("WORKER", "assignments.manage"));
check("MANAGER can create assignments (assignments.manage)", hasPermission("MANAGER", "assignments.manage"));
check("WORKER cannot register employees (users.manage)", !hasPermission("WORKER", "users.manage"));
check("MANAGER can register employees (users.manage)", hasPermission("MANAGER", "users.manage"));
check("WORKER cannot activate or deactivate employees", !hasPermission("WORKER", "employees.manage"));
check("WORKER cannot see the worker list (employees.view)", !hasPermission("WORKER", "employees.view"));

// --- Scheduling (Stage 3.1): own availability and shift crew
check("permission exists: availability.manage_own", ALL_PERMISSIONS.includes("availability.manage_own"));
check("availability.manage_own is an own permission", OWN_PERMISSIONS.includes("availability.manage_own"));
check("WORKER has availability.manage_own", hasPermission("WORKER", "availability.manage_own"));
check("MANAGER does not get availability.manage_own (uses schedule.manage)", !hasPermission("MANAGER", "availability.manage_own") && hasPermission("MANAGER", "schedule.manage"));
check("WORKER cannot schedule.manage", !hasPermission("WORKER", "schedule.manage"));
check("WORKER manages own availability", canAccessRecord(worker, "availability", "manage", worker.id));
check("WORKER reads own availability", canAccessRecord(worker, "availability", "read", worker.id));
check("WORKER cannot read another worker's availability", !canAccessRecord(worker, "availability", "read", otherWorkerId));
check("WORKER cannot manage another worker's availability", !canAccessRecord(worker, "availability", "manage", otherWorkerId));
check("WORKER cannot manage availability without owner", !canAccessRecord(worker, "availability", "manage", null));
check("MANAGER reads and manages any availability", canAccessRecord(manager1, "availability", "read", otherWorkerId) && canAccessRecord(manager1, "availability", "manage", otherWorkerId));
check("WORKER reads own shift crew rule", canAccessRecord(worker, "shiftCrew", "read", worker.id));
check("WORKER cannot read shift crew of another worker", !canAccessRecord(worker, "shiftCrew", "read", otherWorkerId));
check("WORKER cannot manage a shift crew", !canAccessRecord(worker, "shiftCrew", "manage", worker.id));
check("MANAGER manages any shift crew", canAccessRecord(manager1, "shiftCrew", "manage", null));
check("unknown role cannot manage own availability", !canAccessRecord({ id: "x", role: "DIRECTOR" }, "availability", "manage", "x"));

// --- Managers are identical and work on each other's records
check(
  "both managers have identical permission sets",
  JSON.stringify(permissionsForRole(manager1.role).sort()) === JSON.stringify(permissionsForRole(manager2.role).sort()),
);
for (const resource of Object.keys(RECORD_ACCESS)) {
  check(`MANAGER reads any worker's ${resource}`, canAccessRecord(manager1, resource, "read", otherWorkerId));
  check(`MANAGER manages any worker's ${resource}`, canAccessRecord(manager1, resource, "manage", otherWorkerId));
  check(`MANAGER manages ${resource} owned by another manager`, canAccessRecord(manager2, resource, "manage", manager1.id));
  check(`MANAGER manages ${resource} without owner`, canAccessRecord(manager1, resource, "manage", null));
}

// --- Report
for (const result of results) {
  if (!result.ok) console.log(`FAIL  ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
}
const failed = results.filter((result) => !result.ok).length;
console.log(failed === 0 ? `All ${results.length} permission checks passed.` : `\n${failed} of ${results.length} permission checks failed.`);
process.exitCode = failed === 0 ? 0 : 1;
