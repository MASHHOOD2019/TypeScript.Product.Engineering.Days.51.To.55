// Day 55: Feature Flag Engine (TypeScript, strict mode, erasable syntax only)
//
// Evaluation order (first decision wins):
//   1. Unknown flag            -> ERROR_UNKNOWN_FLAG (caller fallback)
//   2. Kill switch engaged     -> KILL_SWITCH (off, beats everything else)
//   3. Outside schedule window -> SCHEDULE_INACTIVE (off)
//   4. Prerequisite not met    -> PREREQUISITE_FAILED (off, cycle safe)
//   5. First matching rule     -> RULE_MATCH (rule value, on or off)
//   6. Percentage rollout      -> ROLLOUT_IN / ROLLOUT_OUT
//
// Rollout bucketing is deterministic: a stable FNV-1a hash of
// "flagKey:subjectKey" mapped to 0..9999. The same subject always lands
// in the same bucket for a flag, a different flag decorrelates the
// bucket, and raising the percentage only ever adds subjects
// (monotonic inclusion), it never removes one already included.

export type AttributeValue = string | number | boolean;

export interface Subject {
  readonly key: string;
  readonly attributes: Readonly<Record<string, AttributeValue>>;
}

export type RuleOperator = "eq" | "in" | "gt" | "semverGte" | "semverGt";

export interface TargetingRule {
  readonly id: string;
  readonly attribute: string;
  readonly operator: RuleOperator;
  readonly value: AttributeValue | readonly AttributeValue[];
  /** Value served when this rule matches. Defaults to true. */
  readonly serve?: boolean;
}

export interface Prerequisite {
  readonly flagKey: string;
  /** Required evaluated value of the prerequisite flag. Defaults to true. */
  readonly requiredValue?: boolean;
}

export interface ScheduleWindow {
  /** Inclusive start, epoch milliseconds. */
  readonly startsAt: number;
  /** Exclusive end, epoch milliseconds. */
  readonly endsAt: number;
}

export interface Flag {
  readonly key: string;
  /** Kill switch: when true the flag is forced off immediately. */
  readonly killSwitch?: boolean;
  /** Percentage rollout, 0 to 100 inclusive, decimals allowed. */
  readonly rolloutPercent: number;
  readonly rules?: readonly TargetingRule[];
  readonly prerequisites?: readonly Prerequisite[];
  readonly schedule?: ScheduleWindow;
}

export type ReasonCode =
  | "ERROR_UNKNOWN_FLAG"
  | "KILL_SWITCH"
  | "SCHEDULE_INACTIVE"
  | "PREREQUISITE_FAILED"
  | "RULE_MATCH"
  | "ROLLOUT_IN"
  | "ROLLOUT_OUT";

export interface Evaluation {
  readonly flagKey: string;
  readonly value: boolean;
  readonly reason: ReasonCode;
  /** Bucket 0..9999 when rollout decided, otherwise null. */
  readonly bucket: number | null;
  readonly ruleId: string | null;
  readonly prerequisiteKey: string | null;
}

const BUCKET_COUNT = 10000;

/** Stable 32-bit FNV-1a hash. Same input, same output, every process. */
export function stableHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Deterministic bucket in 0..9999 for a flag and subject pair. */
export function bucketFor(flagKey: string, subjectKey: string): number {
  return stableHash(flagKey + ":" + subjectKey) % BUCKET_COUNT;
}

function parseSemver(raw: string): readonly number[] | null {
  const core = raw.trim().replace(/^v/, "").split("-")[0] ?? "";
  const parts = core.split(".");
  if (parts.length === 0 || parts.length > 3) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    nums.push(Number(part));
  }
  while (nums.length < 3) nums.push(0);
  return nums;
}

/** Compare two semver-ish strings: -1, 0, 1, or null if unparsable. */
export function compareSemver(a: string, b: string): number | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left === null || right === null) return null;
  for (let i = 0; i < 3; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

function ruleMatches(rule: TargetingRule, subject: Subject): boolean {
  const actual: AttributeValue | undefined = subject.attributes[rule.attribute];
  if (actual === undefined) return false;
  switch (rule.operator) {
    case "eq":
      return !Array.isArray(rule.value) && actual === rule.value;
    case "in":
      return Array.isArray(rule.value) && rule.value.includes(actual);
    case "gt":
      return (
        typeof actual === "number" &&
        typeof rule.value === "number" &&
        actual > rule.value
      );
    case "semverGte":
    case "semverGt": {
      if (typeof actual !== "string" || typeof rule.value !== "string") {
        return false;
      }
      const cmp = compareSemver(actual, rule.value);
      if (cmp === null) return false;
      return rule.operator === "semverGte" ? cmp >= 0 : cmp > 0;
    }
  }
}

function validateFlag(flag: Flag): void {
  if (flag.key.trim() === "") throw new Error("flag key must not be empty");
  if (
    !Number.isFinite(flag.rolloutPercent) ||
    flag.rolloutPercent < 0 ||
    flag.rolloutPercent > 100
  ) {
    throw new RangeError(
      "rolloutPercent for " + flag.key + " must be between 0 and 100",
    );
  }
  if (flag.schedule !== undefined && flag.schedule.endsAt <= flag.schedule.startsAt) {
    throw new RangeError("schedule for " + flag.key + " ends before it starts");
  }
}

export class FlagEngine {
  private readonly flags: ReadonlyMap<string, Flag>;

  constructor(flags: readonly Flag[]) {
    const map = new Map<string, Flag>();
    for (const flag of flags) {
      validateFlag(flag);
      if (map.has(flag.key)) throw new Error("duplicate flag key: " + flag.key);
      map.set(flag.key, flag);
    }
    this.flags = map;
  }

  evaluate(
    flagKey: string,
    subject: Subject,
    now: number = Date.now(),
    fallback: boolean = false,
  ): Evaluation {
    return this.evaluateInner(flagKey, subject, now, fallback, new Set<string>());
  }

  evaluateAll(
    subject: Subject,
    now: number = Date.now(),
  ): ReadonlyMap<string, Evaluation> {
    const out = new Map<string, Evaluation>();
    for (const key of this.flags.keys()) {
      out.set(key, this.evaluate(key, subject, now));
    }
    return out;
  }

  private evaluateInner(
    flagKey: string,
    subject: Subject,
    now: number,
    fallback: boolean,
    visiting: ReadonlySet<string>,
  ): Evaluation {
    const base = { flagKey, bucket: null, ruleId: null, prerequisiteKey: null };
    const flag = this.flags.get(flagKey);
    if (flag === undefined) {
      return { ...base, value: fallback, reason: "ERROR_UNKNOWN_FLAG" };
    }
    if (flag.killSwitch === true) {
      return { ...base, value: false, reason: "KILL_SWITCH" };
    }
    if (
      flag.schedule !== undefined &&
      (now < flag.schedule.startsAt || now >= flag.schedule.endsAt)
    ) {
      return { ...base, value: false, reason: "SCHEDULE_INACTIVE" };
    }
    // Cycle guard: a flag already on the prerequisite path fails closed.
    if (visiting.has(flagKey)) {
      return {
        ...base,
        value: false,
        reason: "PREREQUISITE_FAILED",
        prerequisiteKey: flagKey,
      };
    }
    const nextVisiting = new Set<string>(visiting);
    nextVisiting.add(flagKey);
    for (const prereq of flag.prerequisites ?? []) {
      const required = prereq.requiredValue ?? true;
      const result = this.evaluateInner(
        prereq.flagKey,
        subject,
        now,
        false,
        nextVisiting,
      );
      if (result.value !== required) {
        return {
          ...base,
          value: false,
          reason: "PREREQUISITE_FAILED",
          prerequisiteKey: prereq.flagKey,
        };
      }
    }
    for (const rule of flag.rules ?? []) {
      if (ruleMatches(rule, subject)) {
        return {
          ...base,
          value: rule.serve ?? true,
          reason: "RULE_MATCH",
          ruleId: rule.id,
        };
      }
    }
    const bucket = bucketFor(flag.key, subject.key);
    const threshold = Math.round(flag.rolloutPercent * 100);
    const included = bucket < threshold;
    return {
      ...base,
      value: included,
      reason: included ? "ROLLOUT_IN" : "ROLLOUT_OUT",
      bucket,
    };
  }
}
