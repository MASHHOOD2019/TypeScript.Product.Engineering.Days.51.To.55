/**
 * Alarm-system KPI engine aligned with ISA-18.2 / EEMUA 191 practice.
 *
 * An "activation" is an event whose state is `active`. Rates, floods,
 * chattering, bad actors and priority mix are computed from activations.
 * `returned` clears a tag for stale-alarm purposes; `acknowledged` does
 * not, because the underlying condition is still present.
 *
 * Verdict thresholds (documented, deliberately conservative):
 *  - alarms/hour:        pass <= 6,   warn <= 12,  fail > 12
 *                        (~1 per 10 min is the classic manageable rate)
 *  - alarms/day:         pass <= 150, warn <= 300, fail > 300
 *  - time in flood:      pass < 1%,   warn < 5%,   fail >= 5%
 *                        (flood = >10 activations in any rolling 10 min)
 *  - chattering tags:    pass 0,      warn 1-2,    fail >= 3
 *                        (chattering = >=3 activations of one tag in 1 min)
 *  - stale alarms:       pass 0,      warn 1-5,    fail > 5
 *                        (stale = still active > 24 h after activation)
 *  - top-10 share:       pass <= 30%, warn <= 50%, fail > 50%
 *  - priority deviation: pass <= 5pp, warn <= 15pp, fail > 15pp
 *                        (target mix: 80% low / 15% medium / 5% high)
 */

export type AlarmPriority = "high" | "medium" | "low";
export type AlarmState = "active" | "returned" | "acknowledged";
export type Verdict = "pass" | "warn" | "fail";

export interface AlarmEvent {
  readonly tag: string;
  readonly priority: AlarmPriority;
  /** Epoch milliseconds. */
  readonly timestampMs: number;
  readonly state: AlarmState;
}

export interface KpiWindow {
  readonly windowStartMs: number;
  /** Also the evaluation instant for stale-alarm age. */
  readonly windowEndMs: number;
}

export interface BadActor {
  readonly tag: string;
  readonly activations: number;
  readonly sharePercent: number;
}

export interface PriorityMix {
  readonly lowPercent: number;
  readonly mediumPercent: number;
  readonly highPercent: number;
  /** Largest absolute deviation from the 80/15/5 target, percentage points. */
  readonly maxDeviationPp: number;
}

export type KpiResult =
  | { readonly kpi: "alarmsPerHour"; readonly value: number; readonly unit: "alarms/hour"; readonly verdict: Verdict }
  | { readonly kpi: "alarmsPerDay"; readonly value: number; readonly unit: "alarms/day"; readonly verdict: Verdict }
  | { readonly kpi: "timeInFloodPercent"; readonly value: number; readonly unit: "percent"; readonly verdict: Verdict }
  | { readonly kpi: "chatteringTags"; readonly value: number; readonly unit: "tags"; readonly verdict: Verdict }
  | { readonly kpi: "staleAlarms"; readonly value: number; readonly unit: "alarms"; readonly verdict: Verdict }
  | { readonly kpi: "top10SharePercent"; readonly value: number; readonly unit: "percent"; readonly verdict: Verdict }
  | { readonly kpi: "priorityDeviationPp"; readonly value: number; readonly unit: "percentage-points"; readonly verdict: Verdict };

export interface AlarmKpiReport {
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly totalActivations: number;
  readonly alarmsPerHour: number;
  readonly alarmsPerDay: number;
  /** Peak activations in any rolling 10-minute window. */
  readonly peakIn10Minutes: number;
  readonly floodDetected: boolean;
  readonly floodEpisodes: number;
  readonly timeInFloodPercent: number;
  readonly chatteringTags: readonly string[];
  readonly staleTags: readonly string[];
  readonly topBadActors: readonly BadActor[];
  readonly top10SharePercent: number;
  readonly priorityMix: PriorityMix;
  readonly kpis: readonly KpiResult[];
  readonly overallVerdict: Verdict;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const FLOOD_WINDOW_MS = 10 * MINUTE_MS;
const FLOOD_THRESHOLD = 10; // flood is strictly more than this
const PRIORITIES: readonly AlarmPriority[] = ["high", "medium", "low"];
const STATES: readonly AlarmState[] = ["active", "returned", "acknowledged"];

function validate(events: readonly AlarmEvent[], window: KpiWindow): void {
  if (!Number.isFinite(window.windowStartMs) || !Number.isFinite(window.windowEndMs)) {
    throw new RangeError("window bounds must be finite epoch milliseconds");
  }
  if (window.windowEndMs <= window.windowStartMs) {
    throw new RangeError("windowEndMs must be greater than windowStartMs");
  }
  for (const e of events) {
    if (typeof e.tag !== "string" || e.tag.trim() === "") {
      throw new TypeError("alarm tag must be a non-empty string");
    }
    if (!PRIORITIES.includes(e.priority)) {
      throw new TypeError(`invalid alarm priority: ${String(e.priority)}`);
    }
    if (!STATES.includes(e.state)) {
      throw new TypeError(`invalid alarm state: ${String(e.state)}`);
    }
    if (!Number.isFinite(e.timestampMs) || e.timestampMs < 0) {
      throw new RangeError("timestampMs must be a finite, non-negative number");
    }
  }
}

function verdictFor(value: number, passMax: number, warnMax: number, strictPass = false): Verdict {
  const passes = strictPass ? value < passMax : value <= passMax;
  if (passes) return "pass";
  return value < warnMax || (!strictPass && value <= warnMax) ? "warn" : "fail";
}

function worst(a: Verdict, b: Verdict): Verdict {
  const rank: Readonly<Record<Verdict, number>> = { pass: 0, warn: 1, fail: 2 };
  return rank[a] >= rank[b] ? a : b;
}

export function computeAlarmKpis(
  events: readonly AlarmEvent[],
  window: KpiWindow,
): AlarmKpiReport {
  validate(events, window);
  const { windowStartMs: start, windowEndMs: end } = window;
  const durationMs = end - start;

  const sorted = [...events].sort((a, b) => a.timestampMs - b.timestampMs);
  const activations = sorted.filter(
    (e) => e.state === "active" && e.timestampMs >= start && e.timestampMs < end,
  );
  const total = activations.length;
  const alarmsPerHour = total / (durationMs / HOUR_MS);
  const alarmsPerDay = total / (durationMs / DAY_MS);

  // Rolling 10-minute flood scan (two pointers over activation times).
  // A flood interval is [t, t+10min) for each activation t that starts a
  // window holding >10 activations; overlapping intervals merge into
  // episodes, and merged duration / window duration is time-in-flood.
  const times = activations.map((e) => e.timestampMs);
  let peakIn10Minutes = 0;
  const floodIntervals: Array<readonly [number, number]> = [];
  let right = 0;
  for (let left = 0; left < times.length; left += 1) {
    if (right < left) right = left;
    while (right < times.length && (times[right] as number) < (times[left] as number) + FLOOD_WINDOW_MS) {
      right += 1;
    }
    const count = right - left;
    if (count > peakIn10Minutes) peakIn10Minutes = count;
    if (count > FLOOD_THRESHOLD) {
      floodIntervals.push([times[left] as number, (times[left] as number) + FLOOD_WINDOW_MS]);
    }
  }
  let floodMs = 0;
  let floodEpisodes = 0;
  let mergeStart = -1;
  let mergeEnd = -1;
  for (const [s, e] of floodIntervals) {
    const clippedEnd = Math.min(e, end);
    if (mergeStart === -1) {
      mergeStart = s; mergeEnd = clippedEnd; floodEpisodes += 1;
    } else if (s <= mergeEnd) {
      mergeEnd = Math.max(mergeEnd, clippedEnd);
    } else {
      floodMs += mergeEnd - mergeStart;
      mergeStart = s; mergeEnd = clippedEnd; floodEpisodes += 1;
    }
  }
  if (mergeStart !== -1) floodMs += mergeEnd - mergeStart;
  const timeInFloodPercent = (floodMs / durationMs) * 100;

  // Per-tag activation times: chattering + bad actors.
  const byTag = new Map<string, number[]>();
  for (const e of activations) {
    const list = byTag.get(e.tag);
    if (list) list.push(e.timestampMs);
    else byTag.set(e.tag, [e.timestampMs]);
  }
  const chatteringTags: string[] = [];
  for (const [tag, tagTimes] of byTag) {
    for (let i = 0; i + 2 < tagTimes.length; i += 1) {
      if ((tagTimes[i + 2] as number) - (tagTimes[i] as number) <= MINUTE_MS) {
        chatteringTags.push(tag);
        break;
      }
    }
  }
  chatteringTags.sort();

  const topBadActors: BadActor[] = [...byTag.entries()]
    .map(([tag, tagTimes]) => ({
      tag,
      activations: tagTimes.length,
      sharePercent: total === 0 ? 0 : (tagTimes.length / total) * 100,
    }))
    .sort((a, b) => b.activations - a.activations || a.tag.localeCompare(b.tag))
    .slice(0, 10);
  const top10SharePercent = topBadActors.reduce((sum, a) => sum + a.sharePercent, 0);

  // Stale: last activation at/before window end with no later return,
  // older than 24 h at evaluation time. Events before the window count
  // here, because a standing alarm does not stop being stale at midnight.
  const lastActive = new Map<string, number>();
  const lastReturned = new Map<string, number>();
  for (const e of sorted) {
    if (e.timestampMs > end) continue;
    if (e.state === "active") lastActive.set(e.tag, e.timestampMs);
    else if (e.state === "returned") lastReturned.set(e.tag, e.timestampMs);
  }
  const staleTags: string[] = [];
  for (const [tag, activeMs] of lastActive) {
    const returnedMs = lastReturned.get(tag);
    const stillActive = returnedMs === undefined || returnedMs < activeMs;
    if (stillActive && end - activeMs > DAY_MS) staleTags.push(tag);
  }
  staleTags.sort();

  const counts: Record<AlarmPriority, number> = { high: 0, medium: 0, low: 0 };
  for (const e of activations) counts[e.priority] += 1;
  const pct = (n: number): number => (total === 0 ? 0 : (n / total) * 100);
  const priorityMix: PriorityMix = {
    lowPercent: pct(counts.low),
    mediumPercent: pct(counts.medium),
    highPercent: pct(counts.high),
    maxDeviationPp: total === 0
      ? 0
      : Math.max(
          Math.abs(pct(counts.low) - 80),
          Math.abs(pct(counts.medium) - 15),
          Math.abs(pct(counts.high) - 5),
        ),
  };

  const kpis: KpiResult[] = [
    { kpi: "alarmsPerHour", value: alarmsPerHour, unit: "alarms/hour", verdict: verdictFor(alarmsPerHour, 6, 12) },
    { kpi: "alarmsPerDay", value: alarmsPerDay, unit: "alarms/day", verdict: verdictFor(alarmsPerDay, 150, 300) },
    { kpi: "timeInFloodPercent", value: timeInFloodPercent, unit: "percent", verdict: verdictFor(timeInFloodPercent, 1, 5, true) },
    { kpi: "chatteringTags", value: chatteringTags.length, unit: "tags", verdict: verdictFor(chatteringTags.length, 0, 2) },
    { kpi: "staleAlarms", value: staleTags.length, unit: "alarms", verdict: verdictFor(staleTags.length, 0, 5) },
    { kpi: "top10SharePercent", value: top10SharePercent, unit: "percent", verdict: verdictFor(top10SharePercent, 30, 50) },
    { kpi: "priorityDeviationPp", value: priorityMix.maxDeviationPp, unit: "percentage-points", verdict: verdictFor(priorityMix.maxDeviationPp, 5, 15) },
  ];

  return {
    windowStartMs: start,
    windowEndMs: end,
    totalActivations: total,
    alarmsPerHour,
    alarmsPerDay,
    peakIn10Minutes,
    floodDetected: floodEpisodes > 0,
    floodEpisodes,
    timeInFloodPercent,
    chatteringTags,
    staleTags,
    topBadActors,
    top10SharePercent,
    priorityMix,
    kpis,
    overallVerdict: kpis.reduce<Verdict>((acc, k) => worst(acc, k.verdict), "pass"),
  };
}
