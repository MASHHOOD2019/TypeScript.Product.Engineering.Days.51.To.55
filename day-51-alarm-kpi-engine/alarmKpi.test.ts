import assert from "node:assert/strict";
import { test } from "node:test";
import { computeAlarmKpis } from "./alarmKpi.js";
import type { AlarmEvent, AlarmPriority, AlarmState } from "./alarmKpi.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = 1_700_000_000_000;

function ev(
  tag: string,
  offsetMs: number,
  priority: AlarmPriority = "low",
  state: AlarmState = "active",
): AlarmEvent {
  return { tag, priority, timestampMs: T0 + offsetMs, state };
}

test("rates: 12 activations over 2 hours is 6/hour and 144/day, pass", () => {
  const events = Array.from({ length: 12 }, (_, i) => ev(`TAG-${i}`, i * 10 * 60_000));
  const r = computeAlarmKpis(events, { windowStartMs: T0, windowEndMs: T0 + 2 * HOUR });
  assert.equal(r.totalActivations, 12);
  assert.equal(r.alarmsPerHour, 6);
  assert.equal(r.alarmsPerDay, 144);
  assert.equal(r.kpis.find((k) => k.kpi === "alarmsPerHour")?.verdict, "pass");
});

test("flood: 11 activations inside 10 minutes is a flood episode", () => {
  const events = Array.from({ length: 11 }, (_, i) => ev(`F-${i}`, i * 30_000));
  const r = computeAlarmKpis(events, { windowStartMs: T0, windowEndMs: T0 + DAY });
  assert.equal(r.peakIn10Minutes, 11);
  assert.equal(r.floodDetected, true);
  assert.equal(r.floodEpisodes, 1);
  // Merged flood interval is exactly the first 10-minute window.
  assert.ok(Math.abs(r.timeInFloodPercent - (600_000 / DAY) * 100) < 1e-9);
  assert.equal(r.kpis.find((k) => k.kpi === "timeInFloodPercent")?.verdict, "pass");
});

test("exactly 10 in 10 minutes is not a flood (threshold is >10)", () => {
  const events = Array.from({ length: 10 }, (_, i) => ev(`F-${i}`, i * 30_000));
  const r = computeAlarmKpis(events, { windowStartMs: T0, windowEndMs: T0 + DAY });
  assert.equal(r.peakIn10Minutes, 10);
  assert.equal(r.floodDetected, false);
  assert.equal(r.timeInFloodPercent, 0);
});

test("chattering: 3 activations of one tag within a minute", () => {
  const events = [ev("PUMP-1", 0), ev("PUMP-1", 20_000), ev("PUMP-1", 40_000),
    ev("VALVE-2", 0), ev("VALVE-2", 120_000), ev("VALVE-2", 240_000)];
  const r = computeAlarmKpis(events, { windowStartMs: T0, windowEndMs: T0 + DAY });
  assert.deepEqual(r.chatteringTags, ["PUMP-1"]);
  assert.equal(r.kpis.find((k) => k.kpi === "chatteringTags")?.verdict, "warn");
});

test("stale: active >24h with no return; returned and ack-only handled", () => {
  const events = [
    ev("OLD-1", 0),                                     // never returned -> stale
    ev("OLD-2", 0), ev("OLD-2", HOUR, "low", "returned"), // returned -> not stale
    ev("OLD-3", 0), ev("OLD-3", HOUR, "low", "acknowledged"), // ack != cleared -> stale
    ev("NEW-1", 47 * HOUR),                             // 1h old at evaluation
  ];
  const r = computeAlarmKpis(events, { windowStartMs: T0, windowEndMs: T0 + 48 * HOUR });
  assert.deepEqual(r.staleTags, ["OLD-1", "OLD-3"]);
});

test("top-10 bad actors share and ordering with tie-break", () => {
  const events: AlarmEvent[] = [];
  for (let i = 0; i < 50; i += 1) events.push(ev("BAD-1", i * 60_000));
  for (let i = 0; i < 30; i += 1) events.push(ev("BAD-2", i * 60_000));
  for (let i = 0; i < 20; i += 1) events.push(ev(`OK-${i}`, i * 60_000));
  const r = computeAlarmKpis(events, { windowStartMs: T0, windowEndMs: T0 + DAY });
  assert.equal(r.topBadActors[0]?.tag, "BAD-1");
  assert.equal(r.topBadActors[0]?.sharePercent, 50);
  assert.equal(r.topBadActors.length, 10);
  // 50 + 30 + eight 1% tags = 88%
  assert.equal(r.top10SharePercent, 88);
  assert.equal(r.kpis.find((k) => k.kpi === "top10SharePercent")?.verdict, "fail");
});

test("priority mix against 80/15/5 target", () => {
  const events: AlarmEvent[] = [];
  for (let i = 0; i < 80; i += 1) events.push(ev(`L-${i}`, i * 60_000, "low"));
  for (let i = 0; i < 15; i += 1) events.push(ev(`M-${i}`, i * 60_000, "medium"));
  for (let i = 0; i < 5; i += 1) events.push(ev(`H-${i}`, i * 60_000, "high"));
  const r = computeAlarmKpis(events, { windowStartMs: T0, windowEndMs: T0 + DAY });
  assert.equal(r.priorityMix.lowPercent, 80);
  assert.equal(r.priorityMix.maxDeviationPp, 0);
  assert.equal(r.kpis.find((k) => k.kpi === "priorityDeviationPp")?.verdict, "pass");

  const skewed = computeAlarmKpis(
    Array.from({ length: 10 }, (_, i) => ev(`H-${i}`, i * 60_000, "high")),
    { windowStartMs: T0, windowEndMs: T0 + DAY },
  );
  assert.equal(skewed.priorityMix.highPercent, 100);
  assert.equal(skewed.kpis.find((k) => k.kpi === "priorityDeviationPp")?.verdict, "fail");
  assert.equal(skewed.overallVerdict, "fail");
});

test("empty window: zero rates, no flood, overall pass", () => {
  const r = computeAlarmKpis([], { windowStartMs: T0, windowEndMs: T0 + DAY });
  assert.equal(r.totalActivations, 0);
  assert.equal(r.alarmsPerHour, 0);
  assert.equal(r.floodDetected, false);
  assert.deepEqual(r.topBadActors, []);
  assert.equal(r.overallVerdict, "pass");
});

test("validation rejects bad window, tag, timestamp and priority", () => {
  assert.throws(
    () => computeAlarmKpis([], { windowStartMs: T0, windowEndMs: T0 }),
    RangeError,
  );
  assert.throws(
    () => computeAlarmKpis([ev("  ", 0)], { windowStartMs: T0, windowEndMs: T0 + DAY }),
    TypeError,
  );
  assert.throws(
    () => computeAlarmKpis(
      [{ tag: "X", priority: "low", timestampMs: Number.NaN, state: "active" }],
      { windowStartMs: T0, windowEndMs: T0 + DAY },
    ),
    RangeError,
  );
  assert.throws(
    () => computeAlarmKpis(
      // Runtime guard for untyped callers crossing a JSON boundary.
      [{ tag: "X", priority: "critical", timestampMs: T0, state: "active" } as unknown as AlarmEvent],
      { windowStartMs: T0, windowEndMs: T0 + DAY },
    ),
    TypeError,
  );
});

test("events outside the window do not inflate rates", () => {
  const events = [ev("A", -HOUR), ev("B", 30 * 60_000), ev("C", 3 * HOUR)];
  const r = computeAlarmKpis(events, { windowStartMs: T0, windowEndMs: T0 + 2 * HOUR });
  assert.equal(r.totalActivations, 1);
  assert.equal(r.alarmsPerHour, 0.5);
});
