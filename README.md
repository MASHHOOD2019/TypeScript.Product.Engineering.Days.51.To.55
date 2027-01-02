# TypeScript Product Engineering - Days 51 to 55

Strictly typed TypeScript product engineering for sellable industrial and AI tools. No any, ever.

## Day 51: Alarm KPI Engine (ISA-18.2 / EEMUA 191)

[`day-51-alarm-kpi-engine/`](day-51-alarm-kpi-engine/) - an operator
facing hundreds of alarms a shift stops reading them, and the one that
mattered leaves with the noise. Alarm systems are audited against
numbers, so this engine computes exactly those numbers from raw alarm
events.

Research basis: ISA-18.2 and EEMUA 191 benchmarks - roughly 150
annunciated alarms per operator per day as very likely acceptable, a
flood as more than 10 alarms in any 10-minute window with under about 1%
of time in flood, zero chattering alarms, stale alarms active over 24
hours kept under 5, top-10 bad actors at about 1-5% of annunciations,
and an 80/15/5 low/medium/high priority split. Sources:
https://schematicforge.com/reference/alarm-kpis and
https://www.tdl-ia.com/insights/isa-18-2-alarm-management-lifecycle-rationalization-kpi.html

Design: strict TypeScript with readonly event types and a
discriminated-union KPI result, no `any`; rolling-window flood detection
with merged episodes and time-in-flood percentage, chattering and stale
detection (acknowledgement does not clear a stale alarm, return does),
bad-actor share with deterministic tie-breaking, priority-mix deviation,
and a pass/warn/fail verdict per KPI plus an overall verdict. Runtime
validation guards the untyped JSON boundary.

Tests: 10/10 node:test cases pass (run via Node type-stripping; the
pushed test imports `./alarmKpi.js` for a tsc build).

```bash
cd day-51-alarm-kpi-engine
npx tsc && node --test
```

![Day 51 actual test output](docs/screenshots/day-51-output.svg)

## Day 53: Maintenance Due Engine (TypeScript)

[`day-53-maintenance-due-engine/`](day-53-maintenance-due-engine/) -
preventive maintenance falls due two ways: by calendar (lubrication,
statutory inspection) and by use (compressor oil every 2,000 running
hours). A spreadsheet of dates over-services idle machines and
under-services triple-shift ones; a meter plan nobody feeds never
fires. This engine evaluates both triggers and takes whichever comes
first.

Research basis: CMMS practice separates calendar, floating
(from-completion) and meter triggers, with hybrid plans firing on
whichever arrives first. The details that break real schedules are
lead time (the work order must appear before it is due), tolerance or
grace (how late still counts as on time), missed-occurrence handling
(a late fixed-calendar job must not stack duplicate work orders), and
meter-reading discipline. Sources:
https://www.fastmaintenancesoftware.com/learn/how-to-create-preventive-maintenance-schedule
and https://www.tryharmony.ai/pm-scheduling-in-a-cmms

Design: strict TypeScript, no `any`, `evaluate(plan, state, now)` is a
pure function with time injected. Calendar and meter triggers evaluate
independently; the most severe status wins and the result names which
trigger fired. Fixed mode keeps an uncompleted occurrence at its
original due date however many grid dates pass, and a completion
advances to the first grid date after it, so missed occurrences
collapse instead of stacking. Lead and grace windows have exact
boundaries, overdue escalation scales with missed intervals and
criticality, an open work order suppresses duplicate creation without
hiding the true status, and inconsistent state (meter regression,
missing reading) returns a data-error status instead of a silent
not-due.

Tests: 15/15 node:test cases pass via Node type-stripping, including
exact lead/grace boundaries and both hybrid directions.

```bash
cd day-53-maintenance-due-engine
node --test maintenance.test.ts
```

![Day 53 actual test output](docs/screenshots/day-53-output.svg)

## Day 55: Feature Flag Engine (TypeScript)

[`day-55-feature-flag-engine/`](day-55-feature-flag-engine/) - Strict TypeScript feature flag evaluator with deterministic percentage rollout, targeting rules, prerequisites, a kill switch, schedule windows, and machine readable reason codes for every decision.

Research basis: Production flag systems evaluate in a fixed order, checking whether targeting is off, then prerequisites, then individual and rule targeting, and they return both a value and an evaluation reason so operators can explain any decision after the fact, as documented in LaunchDarkly's flag evaluation rules (https://launchdarkly.com/docs/sdk/concepts/flag-evaluation-rules). Percentage rollouts in those systems are never random per request; they hash a stable subject key together with the flag key into a fixed bucket range, so the same subject always lands in the same bucket, different flags decorrelate, and raising the percentage only adds subjects, a pattern described in detail in the targeting and rollouts chapter at ShipSilently Academy (https://www.shipsilently.com/academy/targeting-and-rollouts/).

Design: `FlagEngine` validates its configuration at construction (percentage range, duplicate keys, schedule order) and then evaluates in one documented order: unknown flag returns the caller fallback with `ERROR_UNKNOWN_FLAG`, an engaged kill switch forces off, an inactive schedule window forces off, prerequisites are checked recursively with a cycle guard that fails closed, the first matching targeting rule wins (operators `eq`, `in`, `gt`, `semverGte`, `semverGt`, with rules able to serve false), and finally a stable FNV-1a hash of `flagKey:subjectKey` maps the subject to a bucket in 0..9999 that is compared against the rollout threshold. Every evaluation returns the value, a reason code, and the bucket, rule id, or failed prerequisite that decided it. The code uses erasable TypeScript syntax only (interfaces, type aliases, unions), so Node can run it directly through type-stripping with no build step, while `tsconfig.json` keeps full strict checking for editors and CI.

Tests: 21/21 passing with `node --test` on Node v24.22.1 using native type-stripping, covering hash determinism, bucket range, cross-flag decorrelation, rollout distribution at 25 percent, sticky evaluation, monotonic inclusion when the percentage rises, every targeting operator including numeric semver comparison (1.10.0 above 1.9.9), first-match and serve-false rules, kill switch precedence, schedule boundaries, prerequisite chains and cycles, unknown-flag fallback, and configuration validation.

```bash
cd day-55-feature-flag-engine
node --test flags.test.ts
```

![Day 55 actual test output](docs/screenshots/day-55-output.svg)

## Contributors

- **Mashhood Ali** ([@MASHHOOD2019](https://github.com/MASHHOOD2019)) - author and maintainer.

## License

MIT. See [LICENSE](LICENSE).
