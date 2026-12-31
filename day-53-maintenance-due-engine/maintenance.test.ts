import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate } from "./maintenance.ts";
import type { MaintenancePlan, MaintenanceState } from "./maintenance.ts";

const DAY = 86_400_000;

function state(overrides: Partial<MaintenanceState> = {}): MaintenanceState {
  return {
    lastCompletedAt: "2026-01-01T00:00:00.000Z",
    lastCompletedMeter: null,
    currentMeter: null,
    openWorkOrder: false,
    ...overrides,
  };
}

const floatingPlan: MaintenancePlan = {
  assetId: "PUMP-01",
  calendar: { intervalDays: 30, mode: "floating" },
  leadDays: 7,
  graceDays: 5,
  criticality: "medium",
};
// lastCompleted 2026-01-01 + 30d => next due 2026-01-31,
// lead window from 2026-01-24, grace until 2026-02-05 inclusive.

test("calendar floating: next due drifts from last completion", () => {
  const early = evaluate(floatingPlan, state(), "2026-01-20T00:00:00.000Z");
  assert.equal(early.status, "not_due");
  assert.equal(early.nextDueAt, "2026-01-31T00:00:00.000Z");
  assert.equal(early.shouldCreateWorkOrder, false);
  assert.deepEqual(early.triggeredBy, []);

  const soon = evaluate(floatingPlan, state(), "2026-01-25T00:00:00.000Z");
  assert.equal(soon.status, "due_soon");
  assert.deepEqual(soon.triggeredBy, ["calendar"]);
  assert.equal(soon.shouldCreateWorkOrder, true);
});

test("lead and grace boundaries are exact", () => {
  const dueMs = Date.parse("2026-01-31T00:00:00.000Z");
  // 1ms before the lead window opens: not due.
  assert.equal(evaluate(floatingPlan, state(), dueMs - 7 * DAY - 1).status, "not_due");
  // Exactly at lead start: due_soon. Exactly at due date: due.
  assert.equal(evaluate(floatingPlan, state(), dueMs - 7 * DAY).status, "due_soon");
  assert.equal(evaluate(floatingPlan, state(), dueMs - 1).status, "due_soon");
  assert.equal(evaluate(floatingPlan, state(), dueMs).status, "due");
  // Exactly at grace end: still due (last on-time instant).
  assert.equal(evaluate(floatingPlan, state(), dueMs + 5 * DAY).status, "due");
  // 1ms past grace: overdue.
  const overdue = evaluate(floatingPlan, state(), dueMs + 5 * DAY + 1);
  assert.equal(overdue.status, "overdue");
  assert.ok(Math.abs(overdue.daysOverdue - 5) < 0.001);
});

const fixedPlan: MaintenancePlan = {
  assetId: "CRANE-02",
  calendar: { intervalDays: 30, mode: "fixed", anchorAt: "2026-01-01T00:00:00.000Z" },
  leadDays: 7,
  graceDays: 5,
  criticality: "high",
};
// Grid: ..., 2025-12-02, 2026-01-01, 2026-01-31, 2026-03-02, 2026-04-01, ...

test("fixed mode: missed occurrences collapse to one, nextDueAt does not advance", () => {
  const result = evaluate(
    fixedPlan,
    state({
      lastCompletedAt: "2025-12-02T00:00:00.000Z",
      lastCompletedDueAt: "2025-12-02T00:00:00.000Z",
    }),
    "2026-03-15T00:00:00.000Z", // Jan 31 and Mar 2 grid dates also passed
  );
  assert.equal(result.status, "overdue");
  // Still the single original missed occurrence, not stacked Jan/Feb/Mar dues.
  assert.equal(result.nextDueAt, "2026-01-01T00:00:00.000Z");
  assert.equal(result.daysOverdue, 73);
});

test("fixed mode: very late completion advances by whole intervals past completion", () => {
  const result = evaluate(
    fixedPlan,
    state({
      lastCompletedAt: "2026-03-15T00:00:00.000Z", // done 73 days late
      lastCompletedDueAt: "2026-01-01T00:00:00.000Z",
    }),
    "2026-03-16T00:00:00.000Z",
  );
  // Intervening grid dates (Jan 31, Mar 2) are skipped, not re-due.
  assert.equal(result.nextDueAt, "2026-04-01T00:00:00.000Z");
  assert.equal(result.status, "not_due");
});

test("fixed mode: early completion moves to the following grid date", () => {
  const result = evaluate(
    fixedPlan,
    state({
      lastCompletedAt: "2026-03-28T00:00:00.000Z", // done 4 days early
      lastCompletedDueAt: "2026-04-01T00:00:00.000Z",
    }),
    "2026-03-29T00:00:00.000Z",
  );
  // Not re-due on Apr 1 for the occurrence already completed.
  assert.equal(result.nextDueAt, "2026-05-01T00:00:00.000Z");
  assert.equal(result.status, "not_due");
});

const meterPlan: MaintenancePlan = {
  assetId: "GENSET-03",
  meter: { intervalUnits: 500, meterName: "running_hours", leadUnits: 50, graceUnits: 25 },
  leadDays: 7,
  graceDays: 5,
  criticality: "critical",
};
// lastCompletedMeter 1000 => due at 1500, lead from 1450, grace to 1525.

test("meter trigger with lead/grace unit boundaries", () => {
  const at = (currentMeter: number) =>
    evaluate(meterPlan, state({ lastCompletedMeter: 1000, currentMeter }), "2026-01-10T00:00:00.000Z");
  assert.equal(at(1400).status, "not_due");
  assert.equal(at(1400).nextDueMeter, 1500);
  assert.equal(at(1449).status, "not_due");
  assert.equal(at(1450).status, "due_soon");
  assert.equal(at(1500).status, "due");
  assert.equal(at(1525).status, "due");
  const overdue = at(1526);
  assert.equal(overdue.status, "overdue");
  assert.equal(overdue.unitsOverdue, 26);
  assert.deepEqual(overdue.triggeredBy, ["meter"]);
});

const hybridPlan: MaintenancePlan = {
  assetId: "COMPRESSOR-04",
  calendar: { intervalDays: 90, mode: "floating" },
  meter: { intervalUnits: 500, meterName: "running_hours" },
  leadDays: 7,
  graceDays: 5,
  criticality: "medium",
};

test("hybrid whichever-first: meter fires before calendar", () => {
  const result = evaluate(
    hybridPlan,
    state({ lastCompletedMeter: 1000, currentMeter: 1510 }),
    "2026-01-20T00:00:00.000Z", // calendar due 2026-04-01, far away
  );
  assert.equal(result.status, "overdue"); // meter graceUnits default 0
  assert.deepEqual(result.triggeredBy, ["meter"]);
  assert.equal(result.nextDueAt, "2026-04-01T00:00:00.000Z");
  assert.equal(result.nextDueMeter, 1500);
});

test("hybrid whichever-first: calendar fires before meter; both when both fire", () => {
  const calendarFirst = evaluate(
    hybridPlan,
    state({ lastCompletedMeter: 1000, currentMeter: 1100 }),
    "2026-04-10T00:00:00.000Z", // calendar due Apr 1, grace to Apr 6
  );
  assert.equal(calendarFirst.status, "overdue");
  assert.deepEqual(calendarFirst.triggeredBy, ["calendar"]);

  const both = evaluate(
    hybridPlan,
    state({ lastCompletedMeter: 1000, currentMeter: 1600 }),
    "2026-04-10T00:00:00.000Z",
  );
  assert.equal(both.status, "overdue");
  assert.deepEqual([...both.triggeredBy].sort(), ["calendar", "meter"]);
});

test("overdue escalation by interval multiples and criticality, capped at 5", () => {
  const plan = (criticality: MaintenancePlan["criticality"]): MaintenancePlan => ({
    assetId: "MOTOR-05",
    calendar: { intervalDays: 10, mode: "floating" },
    leadDays: 2,
    graceDays: 0,
    criticality,
  });
  // Due 2026-01-11. On Jan 22: 11 days overdue = 1.1 intervals.
  const now = "2026-01-22T00:00:00.000Z";
  assert.equal(evaluate(plan("medium"), state(), now).escalationLevel, 2); // 1+1+0
  assert.equal(evaluate(plan("high"), state(), now).escalationLevel, 3); // 1+1+1
  assert.equal(evaluate(plan("critical"), state(), now).escalationLevel, 4); // 1+1+2
  // Just overdue, critical: immediate bump even with no full interval elapsed.
  assert.equal(
    evaluate(plan("critical"), state(), "2026-01-12T00:00:00.000Z").escalationLevel,
    3,
  );
  // Long overdue caps at 5. Not overdue => 0.
  assert.equal(evaluate(plan("low"), state(), "2026-06-01T00:00:00.000Z").escalationLevel, 5);
  assert.equal(evaluate(plan("low"), state(), "2026-01-05T00:00:00.000Z").escalationLevel, 0);
});

test("open work order suppresses duplicate creation but not the status", () => {
  const dueNow = "2026-02-01T00:00:00.000Z";
  const open = evaluate(floatingPlan, state({ openWorkOrder: true }), dueNow);
  assert.equal(open.status, "due");
  assert.equal(open.shouldCreateWorkOrder, false);
  assert.equal(open.workOrderSuppressed, true);
  assert.match(open.reason, /already open/);

  const closed = evaluate(floatingPlan, state({ openWorkOrder: false }), dueNow);
  assert.equal(closed.shouldCreateWorkOrder, true);
  assert.equal(closed.workOrderSuppressed, false);

  const notDueOpen = evaluate(
    floatingPlan,
    state({ openWorkOrder: true }),
    "2026-01-10T00:00:00.000Z",
  );
  assert.equal(notDueOpen.status, "not_due");
  assert.equal(notDueOpen.workOrderSuppressed, false);
});

test("meter regression is a data error, never silently not-due", () => {
  const result = evaluate(
    meterPlan,
    state({ lastCompletedMeter: 1000, currentMeter: 900 }),
    "2026-01-10T00:00:00.000Z",
  );
  assert.equal(result.status, "data_error");
  assert.equal(result.shouldCreateWorkOrder, false);
  assert.equal(result.dataErrors.length, 1);
  assert.match(result.dataErrors[0] ?? "", /meter regression/);

  // Data error wins even when the calendar trigger is overdue.
  const hybrid = evaluate(
    hybridPlan,
    state({ lastCompletedMeter: 1000, currentMeter: 10 }),
    "2026-05-01T00:00:00.000Z",
  );
  assert.equal(hybrid.status, "data_error");
});

test("missing meter reading and future completion are data errors", () => {
  const missing = evaluate(
    meterPlan,
    state({ lastCompletedMeter: 1000, currentMeter: null }),
    "2026-01-10T00:00:00.000Z",
  );
  assert.equal(missing.status, "data_error");
  assert.match(missing.dataErrors[0] ?? "", /no current meter reading/);

  const future = evaluate(
    floatingPlan,
    state({ lastCompletedAt: "2026-02-01T00:00:00.000Z" }),
    "2026-01-15T00:00:00.000Z",
  );
  assert.equal(future.status, "data_error");
  assert.match(future.dataErrors[0] ?? "", /in the future/);
});

test("never completed: first due from startsAt / anchor / meter baseline 0", () => {
  const floating = evaluate(
    { ...floatingPlan, startsAt: "2026-01-01T00:00:00.000Z" },
    state({ lastCompletedAt: null }),
    "2026-01-20T00:00:00.000Z",
  );
  assert.equal(floating.nextDueAt, "2026-01-31T00:00:00.000Z");
  assert.equal(floating.status, "not_due");

  const fixed = evaluate(
    {
      assetId: "CRANE-02",
      calendar: { intervalDays: 30, mode: "fixed", anchorAt: "2026-01-15T00:00:00.000Z" },
      leadDays: 7,
      graceDays: 5,
      criticality: "high",
      startsAt: "2026-01-01T00:00:00.000Z",
    },
    state({ lastCompletedAt: null }),
    "2026-01-02T00:00:00.000Z",
  );
  assert.equal(fixed.nextDueAt, "2026-01-15T00:00:00.000Z");

  const meter = evaluate(
    meterPlan,
    state({ lastCompletedAt: null, lastCompletedMeter: null, currentMeter: 600 }),
    "2026-01-10T00:00:00.000Z",
  );
  assert.equal(meter.nextDueMeter, 500);
  assert.equal(meter.status, "overdue");
});

test("epoch-ms now is accepted and reason names the trigger", () => {
  const result = evaluate(floatingPlan, state(), Date.parse("2026-02-10T00:00:00.000Z"));
  assert.equal(result.status, "overdue");
  assert.equal(result.daysOverdue, 10);
  assert.match(result.reason, /overdue \(calendar\)/);
});

test("validation errors throw for malformed plans", () => {
  const now = "2026-01-10T00:00:00.000Z";
  assert.throws(
    () => evaluate({ ...floatingPlan, calendar: undefined, meter: undefined }, state(), now),
    /no trigger/,
  );
  assert.throws(
    () =>
      evaluate(
        { ...floatingPlan, calendar: { intervalDays: 0, mode: "floating" } },
        state(),
        now,
      ),
    /intervalDays/,
  );
  assert.throws(
    () =>
      evaluate(
        { ...floatingPlan, calendar: { intervalDays: 30, mode: "fixed" } },
        state(),
        now,
      ),
    /anchorAt is required/,
  );
  assert.throws(() => evaluate({ ...floatingPlan, leadDays: -1 }, state(), now), /leadDays/);
  assert.throws(() => evaluate({ ...floatingPlan, graceDays: Number.NaN }, state(), now), /graceDays/);
  assert.throws(() => evaluate({ ...floatingPlan, assetId: "  " }, state(), now), /assetId/);
  assert.throws(
    () =>
      evaluate(
        { ...meterPlan, meter: { intervalUnits: 500, meterName: "" } },
        state({ currentMeter: 0 }),
        now,
      ),
    /meterName/,
  );
  assert.throws(() => evaluate(floatingPlan, state(), "not-a-date"), /now/);
});
