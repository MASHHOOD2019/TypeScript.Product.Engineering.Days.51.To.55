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

## Contributors

- **Mashhood Ali** ([@MASHHOOD2019](https://github.com/MASHHOOD2019)) - author and maintainer.

## License

MIT. See [LICENSE](LICENSE).
