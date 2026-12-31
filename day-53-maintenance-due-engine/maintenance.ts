/**
 * Preventive-maintenance due engine.
 *
 * Industrial context: a CMMS (computerised maintenance management system)
 * decides, for every asset and every maintenance plan, whether a work order
 * should exist yet, is due now, or is already overdue. Getting this wrong in
 * either direction costs money: generating work orders too early floods the
 * workshop and stacks duplicates; generating them late turns planned
 * preventive work into unplanned breakdowns. This module is the pure
 * decision core of that system -- plan + asset state + an injected "now" in,
 * a status with reasons out. No I/O, no `Date.now()`, no dependencies, so it
 * is trivially testable and can run identically in a scheduler job, an API
 * handler or a browser.
 *
 * Trigger model
 * -------------
 * A plan has a calendar trigger, a meter trigger, or both (hybrid:
 * whichever fires first wins, e.g. "every 90 days OR every 500 running
 * hours"). Each trigger is evaluated independently and the overall status is
 * the most severe of the two; `triggeredBy` names the trigger(s) that
 * produced the overall status.
 *
 * Calendar modes:
 *  - "floating": next due = last completion + interval. The schedule drifts
 *    with actual completion dates. Right for work where the interval since
 *    the last intervention is what matters (lubrication, filter changes).
 *  - "fixed": due dates sit on a fixed grid, `anchorAt + k * intervalDays`
 *    (anchorAt is any one scheduled due instant on the grid). Right for
 *    statutory / audit-driven work that must happen on schedule regardless
 *    of when the previous one was actually done.
 *
 * Fixed-mode collapse rule (defined precisely, tested below): missed
 * occurrences never stack. While an occurrence is uncompleted, `nextDueAt`
 * stays at that original missed date no matter how many further grid dates
 * pass -- there is exactly one outstanding occurrence. Only a completion
 * advances the schedule, and it advances by whole intervals to the first
 * grid date strictly after max(lastCompletedDueAt, lastCompletedAt):
 * completing very late therefore skips the intervening grid dates instead of
 * instantly re-dueing (no catch-up pile-up), while completing early for a
 * future due date still moves to the following grid date (no immediate
 * re-due). `lastCompletedDueAt` is the scheduled due instant of the
 * occurrence that was completed; if the caller does not track it, the
 * completion instant alone is used as the grid reference.
 *
 * Status windows (boundaries are inclusive/exclusive exactly as written):
 *  - calendar: [nextDue - leadDays, nextDue)          -> "due_soon"
 *              [nextDue, nextDue + graceDays]         -> "due"
 *              (nextDue + graceDays, ...)             -> "overdue"
 *  - meter:    [nextDueMeter - leadUnits, nextDue)   -> "due_soon"
 *              [nextDueMeter, nextDue + graceUnits]   -> "due"
 *              beyond that                            -> "overdue"
 *    leadDays/graceDays are calendar concepts; the meter equivalents are
 *    `leadUnits`/`graceUnits` on the meter trigger (default 0) because a
 *    day-based lead cannot be converted to running hours without a usage
 *    rate this engine deliberately does not invent.
 *
 * Escalation: 0 unless overdue. When overdue,
 *   level = min(5, 1 + floor(overdueRatio) + criticalityBump)
 * where overdueRatio is how many whole intervals the work is past due
 * (daysOverdue/intervalDays and/or unitsOverdue/intervalUnits, max of the
 * two) and criticalityBump is 2 for "critical", 1 for "high", else 0. A
 * critical asset therefore escalates immediately, and any asset escalates
 * one further level per additional interval it remains undone.
 *
 * Duplicate suppression: if a work order is already open, the status still
 * reports the truth (due/overdue) but `shouldCreateWorkOrder` is false and
 * `workOrderSuppressed` is true -- the scheduler must never stack a second
 * work order for the same occurrence.
 *
 * Data errors vs validation errors: a malformed *plan* (no trigger,
 * non-positive interval, fixed mode without an anchor, ...) is a programmer
 * error and throws. Inconsistent *asset state* -- a meter reading lower
 * than the reading at last completion (meter replaced/reset, or a bad
 * sensor value), a missing meter reading, a completion timestamp in the
 * future -- returns status "data_error" with `dataErrors` populated, rather
 * than silently reporting due/not-due from numbers that cannot be trusted.
 * A meter regression in particular must never be read as "not due yet":
 * that is how a reset hour-meter hides a year of missed servicing.
 */

export type Criticality = "low" | "medium" | "high" | "critical";
export type CalendarMode = "fixed" | "floating";
export type MaintenanceStatus =
  | "not_due"
  | "due_soon"
  | "due"
  | "overdue"
  | "data_error";
export type TriggerKind = "calendar" | "meter";

export interface CalendarTrigger {
  readonly intervalDays: number;
  readonly mode: CalendarMode;
  /** A scheduled due instant on the grid. Required for mode "fixed". */
  readonly anchorAt?: string;
}

export interface MeterTrigger {
  readonly intervalUnits: number;
  /** Meter name, e.g. "running_hours", "km", "cycles". */
  readonly meterName: string;
  /** due_soon window in meter units before the due reading. Default 0. */
  readonly leadUnits?: number;
  /** Still-on-time window in meter units past the due reading. Default 0. */
  readonly graceUnits?: number;
}

export interface MaintenancePlan {
  readonly assetId: string;
  readonly calendar?: CalendarTrigger;
  readonly meter?: MeterTrigger;
  /** Work order appears this many days before the calendar due date. */
  readonly leadDays: number;
  /** Late-but-still-on-time window after the calendar due date. */
  readonly graceDays: number;
  readonly criticality: Criticality;
  /**
   * When the plan/asset entered service. Used to compute the first due date
   * when nothing has ever been completed (floating: startsAt + interval;
   * fixed: first grid date on/after startsAt).
   */
  readonly startsAt?: string;
}

export interface MaintenanceState {
  /** ISO timestamp of last completion, or null if never completed. */
  readonly lastCompletedAt: string | null;
  /**
   * Scheduled due instant of the occurrence last completed (fixed mode).
   * Optional; see the collapse rule in the module header.
   */
  readonly lastCompletedDueAt?: string | null;
  /** Meter reading at last completion; null = new asset, baseline 0. */
  readonly lastCompletedMeter: number | null;
  /** Latest meter reading; null = no reading available. */
  readonly currentMeter: number | null;
  /** True when a work order for this plan is already open. */
  readonly openWorkOrder: boolean;
}

export interface CalendarEvaluation {
  readonly status: MaintenanceStatus;
  readonly nextDueAt: string;
  readonly daysOverdue: number;
  readonly daysUntilDue: number;
}

export interface MeterEvaluation {
  readonly status: MaintenanceStatus;
  readonly meterName: string;
  readonly nextDueMeter: number;
  readonly unitsOverdue: number;
  readonly unitsUntilDue: number;
}

export interface MaintenanceEvaluation {
  readonly assetId: string;
  readonly status: MaintenanceStatus;
  /** Trigger(s) whose individual status produced the overall status. */
  readonly triggeredBy: readonly TriggerKind[];
  readonly reason: string;
  readonly nextDueAt: string | null;
  readonly nextDueMeter: number | null;
  readonly daysOverdue: number;
  readonly unitsOverdue: number;
  /** 0 unless overdue; see escalation rule in the module header. */
  readonly escalationLevel: number;
  readonly shouldCreateWorkOrder: boolean;
  readonly workOrderSuppressed: boolean;
  readonly dataErrors: readonly string[];
  readonly calendar: CalendarEvaluation | null;
  readonly meter: MeterEvaluation | null;
}

const DAY_MS = 86_400_000;

const SEVERITY: Readonly<Record<MaintenanceStatus, number>> = {
  not_due: 0,
  due_soon: 1,
  due: 2,
  overdue: 3,
  data_error: 4,
};

const CRITICALITY_BUMP: Readonly<Record<Criticality, number>> = {
  low: 0,
  medium: 0,
  high: 1,
  critical: 2,
};

// ---------------------------------------------------------------------------
// Validation (plan shape: programmer errors throw)
// ---------------------------------------------------------------------------

function requirePositiveFinite(value: number, field: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${field} must be a positive finite number, got ${String(value)}`);
  }
}

function requireNonNegativeFinite(value: number, field: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative finite number, got ${String(value)}`);
  }
}

function parseInstant(value: string | number, field: string): number {
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new RangeError(`${field} is not a valid ISO timestamp / epoch ms: ${String(value)}`);
  }
  return ms;
}

function validatePlan(plan: MaintenancePlan): void {
  if (typeof plan.assetId !== "string" || plan.assetId.trim() === "") {
    throw new TypeError("plan.assetId must be a non-empty string");
  }
  if (plan.calendar === undefined && plan.meter === undefined) {
    throw new TypeError(
      `plan for asset ${plan.assetId} has no trigger: set calendar and/or meter`,
    );
  }
  requireNonNegativeFinite(plan.leadDays, "plan.leadDays");
  requireNonNegativeFinite(plan.graceDays, "plan.graceDays");
  if (!(plan.criticality in CRITICALITY_BUMP)) {
    throw new TypeError(`plan.criticality is invalid: ${String(plan.criticality)}`);
  }
  if (plan.startsAt !== undefined) {
    parseInstant(plan.startsAt, "plan.startsAt");
  }
  if (plan.calendar !== undefined) {
    requirePositiveFinite(plan.calendar.intervalDays, "plan.calendar.intervalDays");
    if (plan.calendar.mode !== "fixed" && plan.calendar.mode !== "floating") {
      throw new TypeError(`plan.calendar.mode is invalid: ${String(plan.calendar.mode)}`);
    }
    if (plan.calendar.mode === "fixed") {
      if (plan.calendar.anchorAt === undefined) {
        throw new TypeError(
          "plan.calendar.anchorAt is required for fixed mode (it defines the due-date grid)",
        );
      }
      parseInstant(plan.calendar.anchorAt, "plan.calendar.anchorAt");
    }
  }
  if (plan.meter !== undefined) {
    requirePositiveFinite(plan.meter.intervalUnits, "plan.meter.intervalUnits");
    if (typeof plan.meter.meterName !== "string" || plan.meter.meterName.trim() === "") {
      throw new TypeError("plan.meter.meterName must be a non-empty string");
    }
    if (plan.meter.leadUnits !== undefined) {
      requireNonNegativeFinite(plan.meter.leadUnits, "plan.meter.leadUnits");
    }
    if (plan.meter.graceUnits !== undefined) {
      requireNonNegativeFinite(plan.meter.graceUnits, "plan.meter.graceUnits");
    }
  }
}

// ---------------------------------------------------------------------------
// Trigger evaluation
// ---------------------------------------------------------------------------

/** First grid instant strictly after `referenceMs` on anchor + k*interval. */
function nextGridAfter(anchorMs: number, intervalMs: number, referenceMs: number): number {
  const k = Math.floor((referenceMs - anchorMs) / intervalMs) + 1;
  return anchorMs + k * intervalMs;
}

/** First grid instant on or after `referenceMs`. */
function gridOnOrAfter(anchorMs: number, intervalMs: number, referenceMs: number): number {
  const k = Math.ceil((referenceMs - anchorMs) / intervalMs);
  return anchorMs + k * intervalMs;
}

function calendarNextDueMs(
  plan: MaintenancePlan,
  trigger: CalendarTrigger,
  state: MaintenanceState,
  dataErrors: string[],
): number | null {
  const intervalMs = trigger.intervalDays * DAY_MS;
  const lastCompletedMs =
    state.lastCompletedAt === null
      ? null
      : parseInstant(state.lastCompletedAt, "state.lastCompletedAt");

  if (trigger.mode === "floating") {
    if (lastCompletedMs !== null) {
      return lastCompletedMs + intervalMs;
    }
    if (plan.startsAt !== undefined) {
      return parseInstant(plan.startsAt, "plan.startsAt") + intervalMs;
    }
    dataErrors.push(
      "calendar trigger cannot be evaluated: no lastCompletedAt and no plan.startsAt",
    );
    return null;
  }

  // Fixed mode: anchorAt presence was enforced by validatePlan.
  const anchorMs = parseInstant(trigger.anchorAt as string, "plan.calendar.anchorAt");
  if (lastCompletedMs === null) {
    // First occurrence: first grid date on/after service start, else anchor.
    return plan.startsAt === undefined
      ? anchorMs
      : gridOnOrAfter(anchorMs, intervalMs, parseInstant(plan.startsAt, "plan.startsAt"));
  }
  const lastDueMs =
    state.lastCompletedDueAt === undefined || state.lastCompletedDueAt === null
      ? null
      : parseInstant(state.lastCompletedDueAt, "state.lastCompletedDueAt");
  // Collapse rule: advance by whole intervals past BOTH the scheduled date
  // of the completed occurrence and the actual completion instant.
  const referenceMs = lastDueMs === null ? lastCompletedMs : Math.max(lastDueMs, lastCompletedMs);
  return nextGridAfter(anchorMs, intervalMs, referenceMs);
}

function evaluateCalendar(
  plan: MaintenancePlan,
  trigger: CalendarTrigger,
  state: MaintenanceState,
  nowMs: number,
  dataErrors: string[],
): CalendarEvaluation | null {
  const nextDueMs = calendarNextDueMs(plan, trigger, state, dataErrors);
  if (nextDueMs === null) {
    return null;
  }
  const leadStartMs = nextDueMs - plan.leadDays * DAY_MS;
  const graceEndMs = nextDueMs + plan.graceDays * DAY_MS;
  let status: MaintenanceStatus;
  if (nowMs > graceEndMs) {
    status = "overdue";
  } else if (nowMs >= nextDueMs) {
    status = "due";
  } else if (nowMs >= leadStartMs) {
    status = "due_soon";
  } else {
    status = "not_due";
  }
  return {
    status,
    nextDueAt: new Date(nextDueMs).toISOString(),
    daysOverdue: Math.max(0, (nowMs - nextDueMs) / DAY_MS),
    daysUntilDue: Math.max(0, (nextDueMs - nowMs) / DAY_MS),
  };
}

function evaluateMeter(
  trigger: MeterTrigger,
  state: MaintenanceState,
  dataErrors: string[],
): MeterEvaluation | null {
  if (state.currentMeter === null) {
    dataErrors.push(
      `meter trigger "${trigger.meterName}" cannot be evaluated: no current meter reading`,
    );
    return null;
  }
  if (!Number.isFinite(state.currentMeter) || state.currentMeter < 0) {
    dataErrors.push(
      `current meter reading for "${trigger.meterName}" is invalid: ${String(state.currentMeter)}`,
    );
    return null;
  }
  const baseline = state.lastCompletedMeter ?? 0;
  if (!Number.isFinite(baseline) || baseline < 0) {
    dataErrors.push(
      `last-completed meter reading for "${trigger.meterName}" is invalid: ${String(state.lastCompletedMeter)}`,
    );
    return null;
  }
  if (state.currentMeter < baseline) {
    dataErrors.push(
      `meter regression on "${trigger.meterName}": current reading ` +
        `${state.currentMeter} is below the reading at last completion ${baseline} ` +
        `(meter replaced/reset or bad reading; refusing to report not-due)`,
    );
    return null;
  }
  const nextDueMeter = baseline + trigger.intervalUnits;
  const leadUnits = trigger.leadUnits ?? 0;
  const graceUnits = trigger.graceUnits ?? 0;
  let status: MaintenanceStatus;
  if (state.currentMeter > nextDueMeter + graceUnits) {
    status = "overdue";
  } else if (state.currentMeter >= nextDueMeter) {
    status = "due";
  } else if (state.currentMeter >= nextDueMeter - leadUnits) {
    status = "due_soon";
  } else {
    status = "not_due";
  }
  return {
    status,
    meterName: trigger.meterName,
    nextDueMeter,
    unitsOverdue: Math.max(0, state.currentMeter - nextDueMeter),
    unitsUntilDue: Math.max(0, nextDueMeter - state.currentMeter),
  };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Evaluate one maintenance plan for one asset at instant `now`
 * (ISO string or epoch milliseconds; injected, never read from the clock).
 */
export function evaluate(
  plan: MaintenancePlan,
  state: MaintenanceState,
  now: string | number,
): MaintenanceEvaluation {
  validatePlan(plan);
  const nowMs = parseInstant(now, "now");
  const dataErrors: string[] = [];

  if (state.lastCompletedAt !== null) {
    const lastCompletedMs = parseInstant(state.lastCompletedAt, "state.lastCompletedAt");
    if (lastCompletedMs > nowMs) {
      dataErrors.push(
        `lastCompletedAt ${state.lastCompletedAt} is in the future relative to now`,
      );
    }
  }

  const calendar =
    plan.calendar === undefined
      ? null
      : evaluateCalendar(plan, plan.calendar, state, nowMs, dataErrors);
  const meter =
    plan.meter === undefined ? null : evaluateMeter(plan.meter, state, dataErrors);

  const base = {
    assetId: plan.assetId,
    nextDueAt: calendar?.nextDueAt ?? null,
    nextDueMeter: meter?.nextDueMeter ?? null,
    daysOverdue: calendar?.daysOverdue ?? 0,
    unitsOverdue: meter?.unitsOverdue ?? 0,
    calendar,
    meter,
  };

  if (dataErrors.length > 0) {
    return {
      ...base,
      status: "data_error",
      triggeredBy: [],
      reason: `data error: ${dataErrors.join("; ")}`,
      escalationLevel: 0,
      shouldCreateWorkOrder: false,
      workOrderSuppressed: false,
      dataErrors,
    };
  }

  // Most severe trigger wins (whichever-first hybrid semantics).
  const candidates: { kind: TriggerKind; status: MaintenanceStatus }[] = [];
  if (calendar !== null) candidates.push({ kind: "calendar", status: calendar.status });
  if (meter !== null) candidates.push({ kind: "meter", status: meter.status });

  let status: MaintenanceStatus = "not_due";
  for (const candidate of candidates) {
    if (SEVERITY[candidate.status] > SEVERITY[status]) {
      status = candidate.status;
    }
  }
  const triggeredBy: TriggerKind[] =
    status === "not_due"
      ? []
      : candidates.filter((c) => c.status === status).map((c) => c.kind);

  let escalationLevel = 0;
  if (status === "overdue") {
    const ratios: number[] = [];
    if (calendar !== null && plan.calendar !== undefined) {
      ratios.push(calendar.daysOverdue / plan.calendar.intervalDays);
    }
    if (meter !== null && plan.meter !== undefined) {
      ratios.push(meter.unitsOverdue / plan.meter.intervalUnits);
    }
    const overdueRatio = ratios.length === 0 ? 0 : Math.max(...ratios);
    escalationLevel = Math.min(
      5,
      1 + Math.floor(overdueRatio) + CRITICALITY_BUMP[plan.criticality],
    );
  }

  const actionable = status === "due_soon" || status === "due" || status === "overdue";
  const workOrderSuppressed = actionable && state.openWorkOrder;

  return {
    ...base,
    status,
    triggeredBy,
    reason: describeReason(status, triggeredBy, calendar, meter, workOrderSuppressed),
    escalationLevel,
    shouldCreateWorkOrder: actionable && !state.openWorkOrder,
    workOrderSuppressed,
    dataErrors,
  };
}

function describeReason(
  status: MaintenanceStatus,
  triggeredBy: readonly TriggerKind[],
  calendar: CalendarEvaluation | null,
  meter: MeterEvaluation | null,
  workOrderSuppressed: boolean,
): string {
  const parts: string[] = [];
  if (status === "not_due") {
    if (calendar !== null) {
      parts.push(`calendar next due ${calendar.nextDueAt} (${round2(calendar.daysUntilDue)}d away)`);
    }
    if (meter !== null) {
      parts.push(
        `meter "${meter.meterName}" next due at ${meter.nextDueMeter} ` +
          `(${meter.unitsUntilDue} units away)`,
      );
    }
    return `not due: ${parts.join("; ")}`;
  }
  for (const kind of triggeredBy) {
    if (kind === "calendar" && calendar !== null) {
      parts.push(
        status === "due_soon"
          ? `calendar due ${calendar.nextDueAt} within lead window`
          : `calendar due ${calendar.nextDueAt}, ${round2(calendar.daysOverdue)}d overdue`,
      );
    }
    if (kind === "meter" && meter !== null) {
      parts.push(
        status === "due_soon"
          ? `meter "${meter.meterName}" approaching due reading ${meter.nextDueMeter}`
          : `meter "${meter.meterName}" past due reading ${meter.nextDueMeter} ` +
              `by ${meter.unitsOverdue} units`,
      );
    }
  }
  const label = status === "due_soon" ? "due soon" : status;
  const suffix = workOrderSuppressed ? "; work order already open, not stacking a duplicate" : "";
  return `${label} (${triggeredBy.join(" + ")}): ${parts.join("; ")}${suffix}`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
