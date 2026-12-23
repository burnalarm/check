# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Check IDs and the JSON schema
(`schema_version`) are treated as public API.

## [Unreleased]

## [0.2.2] - 2026-12-22

### Fixed
- Database backup charges (`RDS:ChargedBackupUsage`) were explained as a running database, with "expect this
  every month". They now have their own line, which says that snapshots stay until you delete them, even if
  the database is gone.

## [0.2.1] - 2026-12-22

### Added
- Credits and refunds: if AWS took any off, the report now says how much and what's left to pay before
  tax. Before, it only said they were left out, so its total could differ from Cost Explorer's with no
  explanation. This adds one Cost Explorer lookup ($0.01) to a scan. JSON: `bill.credits`.
- A plain explanation for Amazon Neptune.

### Fixed
- "What changed" named only one charge, even when another had risen almost as much. It now names both,
  and says how much everything else went up or down.
- The idle database check listed databases in use next to idle ones without saying which was which.
  Each one is now marked.
- Database cost estimates were too low, most of all for Neptune. Common RDS, Aurora, Neptune and
  DocumentDB instances now use AWS's own list prices, and Multi-AZ storage is counted twice, as AWS does.
- Some amounts were rounded twice, so $121.4998 showed as $122.

## [0.2.0] - 2026-12-22

### Added
- **Your bill, in plain English**, at the top of the report: this month so far against the same days
  last month, what each main charge is, what changed, and how much of the bill it could explain. The
  explanations are a fixed list in `src/bill.ts`. No AI is involved, and nothing leaves your account.
  - It needs one more read-only permission, `ce:GetCostAndUsage` (in `iam-policy.json`). Without it,
    the report says why the bill is missing and the scan carries on.
  - It adds two Cost Explorer lookups ($0.02) to a scan, or a few more for a very large bill.
    `--no-bill` turns it off. `--checks` and `--redact` leave it out too.
  - It never changes the score, the grade or the exit code.
- A line showing how many of AWS's own cost alerts are set up.
- JSON: `bill`, `cost_alerts`, and `plain` on each finding. `schema_version` is still 1.

### Changed
- Each finding now starts with what it means in everyday words. The technical details follow, and
  the "why" explanations use less jargon.

## [0.1.1] - 2026-12-22

### Fixed
- The AWS Budgets check said only your first two budgets are free. Budgets that only send alerts are
  all free; the limit of two applies to budgets with actions.
- The Cost Anomaly Detection check said it runs roughly daily. It runs about three times a day, on
  billing data that can be up to a day old.

### Changed
- README: "Why this exists" now compares the delay of each AWS alert, including the AI cost budgets
  AWS launched in December 2026.

## [0.1.0] - 2026-12-22

### Added
- First public release: a read-only AWS bill-shock risk scan, run with `npx @burnalarm/check`
  (Node.js 22 or newer; AWS CloudShell has it).
- 23 checks across cost guardrails, detection, credential hygiene, expensive resources,
  idle/waste and blast radius, each with a severity, the $ impact and a copy-paste fix.
- Score from 0 to 100 and grade from A to F, with a monthly $ estimate for flagged resources from an embedded price table.
- Text (colored, honours `NO_COLOR`), Markdown (for GitHub issues) and JSON (for CI) output.
- `--fail-under` for CI (exit code 3), `--redact`, `--expected-regions`, `--checks` / `--skip`.
- Parallel scan of all enabled regions; AccessDenied is handled per check (the check is marked "skipped").
- A read-only guard: any non-`Describe/List/Get/Lookup` call throws an error before a request is signed or sent.
- Least-privilege `iam-policy.json`.

[Unreleased]: https://github.com/burnalarm/check/compare/v0.2.2...HEAD
[0.2.2]: https://github.com/burnalarm/check/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/burnalarm/check/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/burnalarm/check/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/burnalarm/check/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/burnalarm/check/releases/tag/v0.1.0
