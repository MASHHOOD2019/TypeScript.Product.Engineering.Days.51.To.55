// Run with Node type-stripping (Node 22.6+ flag, default in Node 23.6+/24):
//   node --test flags.test.ts
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FlagEngine, bucketFor, compareSemver, stableHash } from "./flags.ts";
import type { Flag, Subject } from "./flags.ts";

function subject(key: string, attributes: Subject["attributes"] = {}): Subject {
  return { key, attributes };
}

function engineWith(flag: Flag): FlagEngine {
  return new FlagEngine([flag]);
}

describe("stable hash and bucketing", () => {
  test("hash is deterministic and unsigned", () => {
    assert.equal(stableHash("checkout:user-1"), stableHash("checkout:user-1"));
    assert.ok(stableHash("checkout:user-1") >= 0);
    assert.notEqual(stableHash("checkout:user-1"), stableHash("checkout:user-2"));
  });

  test("bucket stays in 0..9999", () => {
    for (let i = 0; i < 500; i += 1) {
      const bucket = bucketFor("flag", "user-" + String(i));
      assert.ok(bucket >= 0 && bucket < 10000);
    }
  });

  test("same subject, different flag, decorrelated bucket exists", () => {
    let differs = false;
    for (let i = 0; i < 100; i += 1) {
      if (bucketFor("flag-a", "u" + String(i)) !== bucketFor("flag-b", "u" + String(i))) {
        differs = true;
      }
    }
    assert.ok(differs);
  });

  test("rollout distribution is roughly uniform at 25 percent", () => {
    let inside = 0;
    const total = 4000;
    for (let i = 0; i < total; i += 1) {
      if (bucketFor("checkout", "user-" + String(i)) < 2500) inside += 1;
    }
    const ratio = inside / total;
    assert.ok(ratio > 0.2 && ratio < 0.3, "ratio was " + String(ratio));
  });
});

describe("percentage rollout", () => {
  test("0 percent includes nobody, 100 percent includes everybody", () => {
    const off = engineWith({ key: "f", rolloutPercent: 0 });
    const on = engineWith({ key: "f", rolloutPercent: 100 });
    for (let i = 0; i < 100; i += 1) {
      const s = subject("user-" + String(i));
      assert.equal(off.evaluate("f", s).value, false);
      assert.equal(off.evaluate("f", s).reason, "ROLLOUT_OUT");
      assert.equal(on.evaluate("f", s).value, true);
      assert.equal(on.evaluate("f", s).reason, "ROLLOUT_IN");
    }
  });

  test("evaluation is sticky for the same subject", () => {
    const engine = engineWith({ key: "checkout", rolloutPercent: 50 });
    const first = engine.evaluate("checkout", subject("user-42"));
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(engine.evaluate("checkout", subject("user-42")), first);
    }
  });

  test("raising the percentage never removes an included subject", () => {
    const low = engineWith({ key: "checkout", rolloutPercent: 10 });
    const high = engineWith({ key: "checkout", rolloutPercent: 60 });
    for (let i = 0; i < 1000; i += 1) {
      const s = subject("user-" + String(i));
      if (low.evaluate("checkout", s).value) {
        assert.equal(high.evaluate("checkout", s).value, true);
      }
    }
  });
});

describe("targeting rules", () => {
  test("eq rule matches and beats a 0 percent rollout", () => {
    const engine = engineWith({
      key: "f",
      rolloutPercent: 0,
      rules: [{ id: "pro-plan", attribute: "plan", operator: "eq", value: "pro" }],
    });
    const result = engine.evaluate("f", subject("u1", { plan: "pro" }));
    assert.equal(result.value, true);
    assert.equal(result.reason, "RULE_MATCH");
    assert.equal(result.ruleId, "pro-plan");
    assert.equal(engine.evaluate("f", subject("u2", { plan: "free" })).value, false);
  });

  test("in rule matches any listed value", () => {
    const engine = engineWith({
      key: "f",
      rolloutPercent: 0,
      rules: [
        { id: "regions", attribute: "country", operator: "in", value: ["PK", "AE"] },
      ],
    });
    assert.equal(engine.evaluate("f", subject("u1", { country: "AE" })).value, true);
    assert.equal(engine.evaluate("f", subject("u2", { country: "US" })).value, false);
  });

  test("gt rule needs a strictly greater number", () => {
    const engine = engineWith({
      key: "f",
      rolloutPercent: 0,
      rules: [{ id: "seats", attribute: "seats", operator: "gt", value: 10 }],
    });
    assert.equal(engine.evaluate("f", subject("u1", { seats: 11 })).value, true);
    assert.equal(engine.evaluate("f", subject("u2", { seats: 10 })).value, false);
    assert.equal(engine.evaluate("f", subject("u3", { seats: "11" })).value, false);
  });

  test("semverGte and semverGt compare version parts numerically", () => {
    assert.equal(compareSemver("1.10.0", "1.9.9"), 1);
    assert.equal(compareSemver("v2.0", "2.0.0"), 0);
    assert.equal(compareSemver("1.0.0-beta", "1.0.0"), 0);
    assert.equal(compareSemver("not-a-version", "1.0.0"), null);
    const engine = engineWith({
      key: "f",
      rolloutPercent: 0,
      rules: [
        { id: "app", attribute: "appVersion", operator: "semverGte", value: "3.2.0" },
      ],
    });
    assert.equal(
      engine.evaluate("f", subject("u1", { appVersion: "3.10.1" })).value,
      true,
    );
    assert.equal(
      engine.evaluate("f", subject("u2", { appVersion: "3.1.9" })).value,
      false,
    );
  });

  test("first matching rule wins and can serve false", () => {
    const engine = engineWith({
      key: "f",
      rolloutPercent: 100,
      rules: [
        { id: "block", attribute: "plan", operator: "eq", value: "free", serve: false },
        { id: "allow", attribute: "plan", operator: "eq", value: "free" },
      ],
    });
    const result = engine.evaluate("f", subject("u1", { plan: "free" }));
    assert.equal(result.value, false);
    assert.equal(result.ruleId, "block");
  });

  test("missing attribute never matches", () => {
    const engine = engineWith({
      key: "f",
      rolloutPercent: 0,
      rules: [{ id: "r", attribute: "plan", operator: "eq", value: "pro" }],
    });
    assert.equal(engine.evaluate("f", subject("u1")).reason, "ROLLOUT_OUT");
  });
});

describe("kill switch, schedule, prerequisites, errors", () => {
  test("kill switch beats rules and 100 percent rollout", () => {
    const engine = engineWith({
      key: "f",
      killSwitch: true,
      rolloutPercent: 100,
      rules: [{ id: "r", attribute: "plan", operator: "eq", value: "pro" }],
    });
    const result = engine.evaluate("f", subject("u1", { plan: "pro" }));
    assert.equal(result.value, false);
    assert.equal(result.reason, "KILL_SWITCH");
  });

  test("schedule window is start inclusive, end exclusive", () => {
    const engine = engineWith({
      key: "f",
      rolloutPercent: 100,
      schedule: { startsAt: 1000, endsAt: 2000 },
    });
    const s = subject("u1");
    assert.equal(engine.evaluate("f", s, 999).reason, "SCHEDULE_INACTIVE");
    assert.equal(engine.evaluate("f", s, 1000).value, true);
    assert.equal(engine.evaluate("f", s, 1999).value, true);
    assert.equal(engine.evaluate("f", s, 2000).reason, "SCHEDULE_INACTIVE");
  });

  test("prerequisite must evaluate to the required value", () => {
    const engine = new FlagEngine([
      { key: "base", rolloutPercent: 0 },
      { key: "child", rolloutPercent: 100, prerequisites: [{ flagKey: "base" }] },
    ]);
    const result = engine.evaluate("child", subject("u1"));
    assert.equal(result.value, false);
    assert.equal(result.reason, "PREREQUISITE_FAILED");
    assert.equal(result.prerequisiteKey, "base");
  });

  test("prerequisite chain passes when every link is on", () => {
    const engine = new FlagEngine([
      { key: "a", rolloutPercent: 100 },
      { key: "b", rolloutPercent: 100, prerequisites: [{ flagKey: "a" }] },
      { key: "c", rolloutPercent: 100, prerequisites: [{ flagKey: "b" }] },
    ]);
    assert.equal(engine.evaluate("c", subject("u1")).value, true);
  });

  test("prerequisite cycle fails closed instead of recursing forever", () => {
    const engine = new FlagEngine([
      { key: "a", rolloutPercent: 100, prerequisites: [{ flagKey: "b" }] },
      { key: "b", rolloutPercent: 100, prerequisites: [{ flagKey: "a" }] },
    ]);
    const result = engine.evaluate("a", subject("u1"));
    assert.equal(result.value, false);
    assert.equal(result.reason, "PREREQUISITE_FAILED");
  });

  test("unknown flag returns the caller fallback with an error reason", () => {
    const engine = engineWith({ key: "f", rolloutPercent: 100 });
    const result = engine.evaluate("missing", subject("u1"), 0, true);
    assert.equal(result.value, true);
    assert.equal(result.reason, "ERROR_UNKNOWN_FLAG");
    assert.equal(engine.evaluate("missing", subject("u1")).value, false);
  });

  test("invalid configuration is rejected at construction", () => {
    assert.throws(() => new FlagEngine([{ key: "f", rolloutPercent: 101 }]), RangeError);
    assert.throws(() => new FlagEngine([{ key: "f", rolloutPercent: -1 }]), RangeError);
    assert.throws(
      () =>
        new FlagEngine([
          { key: "f", rolloutPercent: 10 },
          { key: "f", rolloutPercent: 20 },
        ]),
      Error,
    );
    assert.throws(
      () =>
        new FlagEngine([
          { key: "f", rolloutPercent: 10, schedule: { startsAt: 2000, endsAt: 1000 } },
        ]),
      RangeError,
    );
  });

  test("evaluateAll returns one evaluation per flag", () => {
    const engine = new FlagEngine([
      { key: "a", rolloutPercent: 100 },
      { key: "b", rolloutPercent: 0 },
    ]);
    const all = engine.evaluateAll(subject("u1"));
    assert.equal(all.size, 2);
    assert.equal(all.get("a")?.value, true);
    assert.equal(all.get("b")?.value, false);
  });
});
