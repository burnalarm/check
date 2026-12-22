# Security policy

BurnAlarm Check runs inside people's AWS accounts, so we take security reports seriously.

## Design guarantees

- **Read-only.** Every AWS SDK client gets a middleware, first in its stack, that throws `ReadOnlyViolation`
  for any operation whose name doesn't start with `Describe`, `List`, `Get` or `Lookup`, and for `Get`
  operations that mint credentials or return secrets or data (`GetSessionToken`, `GetSecretValue`,
  `GetParameter`, `GetObject`, …). It runs before a request is signed or sent. Tests check this against
  real AWS SDK clients.
- **No secrets handled.** The scanner never reads secret access keys or other secret values. Access key IDs
  are masked (`AKIA…WXYZ`), and the account ID is masked by default.
- **No telemetry.** The only network traffic goes to AWS API endpoints.
- **Only AWS's own dependencies.** The package depends only on official `@aws-sdk/client-*` packages.
  The published code is the compiled TypeScript from this repository, unminified, so it can be read
  before it's run.

## Supported versions

Only the latest release gets security fixes.

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Report them privately via
[GitHub Security Advisories](https://github.com/burnalarm/check/security/advisories/new)
("Report a vulnerability"), or email **security@burnalarm.com**.

Please include the version, how to reproduce it, and the impact. We aim to acknowledge reports within
3 business days and to ship a fix or mitigation within 14 days for confirmed issues. We're happy to
credit reporters in the release notes.

Examples of what we want to hear about:
- Any path by which the scanner could call a mutating AWS API.
- Output that could leak secrets or credentials.
- Supply-chain risks in how the scanner is distributed (the npm package, `npx`) or in our CI.
