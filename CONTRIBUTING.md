# Contributing to BurnAlarm Check

Thanks for helping people avoid surprise AWS bills! Contributions of all sizes are welcome: new checks,
price-table refreshes, false-positive fixes, docs.

## Ground rules

1. **No new runtime dependencies.** The package depends only on official `@aws-sdk/client-*` packages, so
   anyone can read what `npx` runs. Use Node's built-in modules for everything else.
2. **Read-only, always.** Only call `Describe*`, `List*`, `Get*` or `Lookup*` APIs. The read-only guard will
   reject anything else, and the tests will fail.
3. **Never print secrets.** Mask access key IDs with `maskKey()`, and pass resource identifiers through
   `sc.rid()` so that `--redact` works.
4. **Every finding needs a fix.** Each check has a *why it matters* (ideally with a dollar figure) and a
   concrete, copy-pasteable fix (a CLI command or a console path).
5. **Degrade gracefully.** AccessDenied should become "skipped", not a crash. Use `sc.regional()` sweeps
   for per-region APIs; they handle denied, opt-in and unavailable regions for you.

## Development setup

Node.js 22.18 or newer runs the TypeScript sources directly, so there's no build step while you work.

```bash
npm install
npm test          # type check, then every test (offline; no AWS access needed)
npm run build     # compile src/ to dist/, which is what gets published
node src/cli.ts --help
```

The tests never touch AWS. [`tests/fakes.ts`](tests/fakes.ts) plugs a simulated account into the real AWS
SDK clients, right after the read-only guard, so every call still goes through the guard. TypeScript checks
every command name and parameter against the SDK's own types, so a typo fails the type check.

To print the README sample: `npm run sample` (or `npm run sample -- markdown` / `json`).

## Adding a check

1. If you need new data, add a memoized helper to [`src/inventory.ts`](src/inventory.ts) so each API is
   called at most once per region.
2. Write the check as a function in [`src/checks.ts`](src/checks.ts) that returns an `Outcome`
   (`pass()`, `fail()` or `info()`), setting `monthlyUsd` when you can estimate cost. Add it to the
   `CHECKS` list with its id, title, category, severity, plain (one everyday sentence saying what a
   failure means), why and fix.
3. Add any new IAM action to `iam-policy.json`. A test checks that the policy covers every API call.
4. Add tests in `tests/checks.test.ts` for pass, fail and AccessDenied, plus a row in the README check table.
5. Add a line to `CHANGELOG.md` under *Unreleased*.

Check IDs are public API (people use them with `--skip` and in CI). Don't rename them without a
deprecation note.

## Explaining another charge

The plain-English bill gets its words from the `KINDS` list in [`src/bill.ts`](src/bill.ts). To explain a
charge we don't cover yet, add an entry that matches AWS's service name, usage type or both. The first
match wins, so put specific charges above whole services. Say what the thing is and what makes it cost
money, in words someone who has never used AWS would follow. Add a row to the list in `tests/bill.test.ts`.

## Updating prices

Prices live in [`src/prices.ts`](src/prices.ts) (`EC2_HOURLY`, `EBS_GB_MONTH`, …), with `PRICES_AS_OF`. Use
public us-east-1 on-demand Linux list prices, round sensibly, and bump `PRICES_AS_OF`.

## Pull requests

- Keep PRs focused, and make sure `npm test` passes.
- Describe the real-world scenario a new check catches, and how you avoided false positives.
- By contributing, you agree that your contributions are licensed under the MIT License.

## Code of conduct

Be kind and constructive. Harassment or abuse of any kind isn't tolerated; maintainers may remove comments or
contributors who don't follow this.
