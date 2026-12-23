# BurnAlarm Check

**Your AWS bill in plain English, and what could make it jump. Takes about a minute.**

A free, read-only scanner that does two things:

1. **Explains your bill.** What you've spent this month, what each main charge actually is, and what
   changed since last month, in words you don't need to know AWS to follow.
2. **Finds what could blow it up.** Missing alerts, signs of stolen keys, forgotten GPU servers, idle
   network gateways and more. You get a score from 0 to 100, a grade from A to F, the monthly dollars
   at stake, and a copy-paste fix for every finding.

[![CI](https://github.com/burnalarm/check/actions/workflows/ci.yml/badge.svg)](https://github.com/burnalarm/check/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 22+](https://img.shields.io/badge/node-22%2B-blue)
![Read-only](https://img.shields.io/badge/AWS-read--only-success)

```bash
# Paste into AWS CloudShell (Node.js is already installed):
npx --yes @burnalarm/check
```

- **Nothing to set up.** `npx` fetches it and runs it. No account to create, and no data leaves your account.
- **Small and readable.** About 2,500 lines of TypeScript, published as plain, unminified JavaScript. Its only dependencies are AWS's own SDK clients.
- **Read-only, enforced in code.** A check inside the AWS SDK blocks any call that isn't a `Describe*`, `List*`, `Get*` or `Lookup*`, before the request is signed or sent. It also blocks `Get*` calls that would mint credentials or read secrets or data (`GetSessionToken`, `GetSecretValue`, `GetParameter`, `GetObject`, …).
- **No AI.** The bill explanations are a fixed list you can read in [`src/bill.ts`](src/bill.ts). When it doesn't know a charge, it says so.
- **Fast.** All enabled regions are scanned in parallel, usually in under a minute.
- **Useful output.** A colored terminal report, Markdown you can paste into a GitHub issue, or JSON for CI with `--fail-under`.

---

## Sample output

From the simulated "messy startup" account used in the test suite (`npm run sample`):

```text
BurnAlarm Check v0.2.2 · your AWS bill explained, and what could make it jump (read-only)
Account 1234••••9012 · 4 regions · 23 checks · 0.3s · 2026-12-20T12:00:00Z

YOUR BILL, IN PLAIN ENGLISH
  December 1–18: $1,474. That's $1,047 more than the same days last month.
  AWS then took $39 off in credits, nearly all for AI models (Bedrock). So for these days you'd pay
  about $1,436, before tax.

  $1,039  Servers (EC2)
          You pay for all the time they're on, busy or not. Stopping one stops this charge, but not
          the one for its disk. Up $1,021 from last month.
    $285  Databases (RDS)
          Most run all day, so expect this every month. $268 of this is for keeping them running,
          used or not. About the same as last month.
     $39  Network gateways (NAT gateways)
          They let private servers reach the internet. Nearly all of this is just for having them,
          used or not. About the same as last month.
     $39  AI models (Bedrock)
          Mostly charged by how much text goes in and comes out. Up $27 from last month.
     $34  Server disks (EBS)
          You pay for the full size of each disk, even if it's empty or its server is off. About the
          same as last month.
     $39  Everything else
          8 smaller charges.

  What changed: almost all of the increase is Servers (EC2) (AWS calls it "BoxUsage:g5.12xlarge"),
  up $1,021.
  Worth a look: At least one very expensive server is running. Details are in the findings below.

  We could explain 99% of this bill. We don't have a plain explanation yet for: AWS IoT Core.
  Amounts are before tax and credits. Leaves out the last two days, which AWS is still adding up.

AWS'S OWN COST ALERTS: 2 of 3 set up (missing: a budget for AI)

WHAT COULD MAKE IT JUMP
╭──────────────────────────────────────────────────────╮
│  SCORE  38/100    GRADE   F     RISK  SEVERE         │
│  0 critical · 3 high · 5 medium · 4 low · 9 passed   │
│  ~$5,470/mo running on flagged resources (estimate)  │
╰──────────────────────────────────────────────────────╯

FINDINGS
 HIGH      At least one very expensive server is running.  ~$4,141/mo
           GPU / very large EC2 instances: 1 expensive instance(s) running (1 GPU/accelerator).
           • us-east-1  i-0gpu00000000000b7  g5.12xlarge  up 9d  $5.67/h (~$4,141/mo) Name=llm-finetune  [GPU/accelerator]
           why: These cost $1 to $100+ an hour each, busy or not. They're what people forget to turn
                off after an AI experiment, and what attackers start first with stolen keys.
           id:  ec2.expensive_instances

 HIGH      Servers are running in a region you don't seem to use.  ~$993/mo
           Instances in otherwise-unused regions (leaked-key pattern): 2 instance(s) running in 1 region(s) with no other footprint: ap-southeast-3.
           • ap-southeast-3  i-0x1f00000000000c1  c5.4xlarge  up 10h  $0.68/h (~$496/mo)
           • ap-southeast-3  i-0x1f00000000000c2  c5.4xlarge  up 10h  $0.68/h (~$496/mo)
           note: Primary regions inferred: us-east-1, us-west-2.
           why: Attackers with stolen keys start servers in regions you never use, hoping you won't
                look. We found nothing else of yours in this region, such as your own network or a
                database, which fits that pattern. Servers mining cryptocurrency can run up $1K–$50K
                before the bill arrives.
           id:  ec2.unexpected_regions

           ⋮  10 more findings, then WORTH A LOOK / PASSED / TOP 3 FIXES

Prices are approximate us-east-1 on-demand list prices (2026-12). Read-only scan; nothing was changed.
───
This was a one-time check. We're building the weekly version: your bill in plain English by email, plus an early alert when something expensive starts. Hear when it's ready: https://burnalarm.com/?s=scanner
```

<details>
<summary><b>Full sample report</b> (all findings, passed checks and the top 3 fixes)</summary>

```text
BurnAlarm Check v0.2.2 · your AWS bill explained, and what could make it jump (read-only)
Account 1234••••9012 · 4 regions · 23 checks · 0.3s · 2026-12-20T12:00:00Z

YOUR BILL, IN PLAIN ENGLISH
  December 1–18: $1,474. That's $1,047 more than the same days last month.
  AWS then took $39 off in credits, nearly all for AI models (Bedrock). So for these days you'd pay
  about $1,436, before tax.

  $1,039  Servers (EC2)
          You pay for all the time they're on, busy or not. Stopping one stops this charge, but not
          the one for its disk. Up $1,021 from last month.
    $285  Databases (RDS)
          Most run all day, so expect this every month. $268 of this is for keeping them running,
          used or not. About the same as last month.
     $39  Network gateways (NAT gateways)
          They let private servers reach the internet. Nearly all of this is just for having them,
          used or not. About the same as last month.
     $39  AI models (Bedrock)
          Mostly charged by how much text goes in and comes out. Up $27 from last month.
     $34  Server disks (EBS)
          You pay for the full size of each disk, even if it's empty or its server is off. About the
          same as last month.
     $39  Everything else
          8 smaller charges.

  What changed: almost all of the increase is Servers (EC2) (AWS calls it "BoxUsage:g5.12xlarge"),
  up $1,021.
  Worth a look: At least one very expensive server is running. Details are in the findings below.

  We could explain 99% of this bill. We don't have a plain explanation yet for: AWS IoT Core.
  Amounts are before tax and credits. Leaves out the last two days, which AWS is still adding up.

AWS'S OWN COST ALERTS: 2 of 3 set up (missing: a budget for AI)

WHAT COULD MAKE IT JUMP
╭──────────────────────────────────────────────────────╮
│  SCORE  38/100    GRADE   F     RISK  SEVERE         │
│  0 critical · 3 high · 5 medium · 4 low · 9 passed   │
│  ~$5,470/mo running on flagged resources (estimate)  │
╰──────────────────────────────────────────────────────╯

FINDINGS
 HIGH      At least one very expensive server is running.  ~$4,141/mo
           GPU / very large EC2 instances: 1 expensive instance(s) running (1 GPU/accelerator).
           • us-east-1  i-0gpu00000000000b7  g5.12xlarge  up 9d  $5.67/h (~$4,141/mo) Name=llm-finetune  [GPU/accelerator]
           why: These cost $1 to $100+ an hour each, busy or not. They're what people forget to turn
                off after an AI experiment, and what attackers start first with stolen keys.
           id:  ec2.expensive_instances

 HIGH      Servers are running in a region you don't seem to use.  ~$993/mo
           Instances in otherwise-unused regions (leaked-key pattern): 2 instance(s) running in 1 region(s) with no other footprint: ap-southeast-3.
           • ap-southeast-3  i-0x1f00000000000c1  c5.4xlarge  up 10h  $0.68/h (~$496/mo)
           • ap-southeast-3  i-0x1f00000000000c2  c5.4xlarge  up 10h  $0.68/h (~$496/mo)
           note: Primary regions inferred: us-east-1, us-west-2.
           why: Attackers with stolen keys start servers in regions you never use, hoping you won't
                look. We found nothing else of yours in this region, such as your own network or a
                database, which fits that pattern. Servers mining cryptocurrency can run up $1K–$50K
                before the bill arrives.
           id:  ec2.unexpected_regions

 HIGH      At least one access key can do anything in your account.
           Admin-level IAM users with access keys: 1 admin-level user(s) with active access keys.
           • agent-bot (AdministratorAccess; 1 active key(s): AKIA…007Q)
           why: If that key leaks, or an AI coding agent makes a mistake with it, nothing stops it
                from starting servers that cost $1,000 an hour.
           id:  iam.admin_keys

 MEDIUM    At least one database is running, but nothing has connected to it for a week.  ~$131/mo
           Idle RDS instances: 1 of 2 database instance(s) had zero connections in the last 7 days.
           • us-west-2  staging-db  db.m5.large mysql  ~$131/mo  [IDLE: 0 connections in 7d]
           • us-east-1  prod-db  db.r6g.large postgres multi-AZ  ~$352/mo  [in use]
           why: A database charges for all the time it's running, whether or not anything uses it.
                No connections for 7 days usually means it was forgotten. Keeping a standby copy
                (Multi-AZ) doubles the cost.
           id:  rds.idle_instances

 MEDIUM    At least one network gateway is costing money but carrying no traffic.  ~$33/mo
           Idle NAT gateways: 1 NAT gateway(s) with no traffic in 7 days (of 2 total).
           • us-west-2  nat-0old000000000002  vpc vpc-staging  ~$33/mo + data  [no traffic in 7d]
           • us-east-1  nat-0app000000000001  vpc vpc-app  ~$33/mo + data  [4.0 GB out in 7d]
           why: A NAT gateway lets private servers reach the internet. Each one costs about $33 a
                month just for having it ($0.045 an hour), plus $0.045 for each GB through it.
                They're easy to leave behind when a test network is no longer used.
           id:  vpc.nat_gateways

 MEDIUM    You use AI models on AWS, but have no spending alert just for them.
           AI spend budget (Bedrock / AI cost governance): Bedrock was invoked recently in us-east-1 but no AI/Bedrock budget exists.
           why: AI costs can climb by thousands of dollars in hours: one publicly reported Bedrock
                bill reached $30K. AWS's free AI cost controls (launched Dec 2026) show Bedrock,
                Quick and Kiro spending within minutes, and can block new Bedrock spending. An
                ordinary budget that covers only Bedrock also helps, but slower.
           id:  ai.cost_budgets

 MEDIUM    AWS's break-in detection is off in some or all regions.
           GuardDuty coverage (all regions): GuardDuty is disabled in 3 of 4 regions.
           • ap-southeast-3
           • eu-west-1
           • us-west-2
           why: GuardDuty watches for signs of a break-in, such as stolen keys being used or someone
                mining cryptocurrency on your account, which is what's behind most $10K–$50K
                surprise bills. Attackers pick regions you never look at, so it needs to be on in
                all of them. Small accounts usually pay a few dollars a month, after a 30-day free
                trial.
           id:  guardduty.enabled

 MEDIUM    Some access keys (passwords for programs) haven't been changed in a long time.
           Access key age (rotation): 2 active access key(s) older than 90 days.
           • agent-bot (key AKIA…007Q, 214d old)
           • legacy-ci (key AKIA…003Z, 610d old)
           why: Leaked keys are the #1 cause of bills run up by strangers. Keys end up in code
                history, laptops, build logs and AI agent settings, and the older one is, the more
                places it has been. Leaked keys have produced public bills of $14K in a single day.
           id:  iam.old_access_keys

 LOW       Old disk backups are adding up.  ~$120/mo
           Old EBS snapshots: Snapshots older than 180 days: up to ~$120/mo.
           • us-east-1  24 snapshot(s) older than 180d  2,400 GiB  up to ~$120/mo
           why: Snapshots are kept until someone deletes them. The real cost is probably lower than
                this estimate, which counts each one at full size ($0.05 per GB each month). AWS
                stores only what changed since the one before.
           id:  ebs.old_snapshots

 LOW       You're paying for disks that aren't attached to any server.  ~$50/mo
           Unattached EBS volumes: 2 unattached volume(s), ~$50/mo.
           • us-east-1  vol-0aaa00000000001  500 GiB gp3  idle 95d  ~$40/mo
           • us-east-1  vol-0aaa00000000002  100 GiB gp2  idle 240d  ~$10/mo
           why: Deleting a server doesn't always delete its disk. The disk keeps charging for its
                full size (about $0.08 per GB each month for gp3) until you delete it.
           id:  ebs.unattached_volumes

 LOW       You're paying for internet addresses that nothing uses.  ~$4/mo
           Unassociated Elastic IPs: 1 unassociated Elastic IP(s), ~$4/mo.
           • us-east-1  eipalloc-0abc000000001  203.0.113.10
           why: Every public address costs $0.005 an hour, about $3.65 a month. One that isn't
                attached to anything is pure waste.
           id:  ec2.idle_elastic_ips

 LOW       Some access keys still work, but nobody uses them.
           Unused active access keys: 1 active key(s) unused for 90+ days or never used.
           • legacy-ci (key AKIA…003Z, last used 190d ago)
           why: A key nobody uses is all risk and no benefit. If it leaks, no one will notice.
           id:  iam.unused_keys

WORTH A LOOK
 i Enabled vs used regions
   4 regions enabled, 3 in use (ap-southeast-3, us-east-1, us-west-2). Consider blocking unused regions with an SCP.
 i AWS spend limits eligibility
   Not in an AWS Organization. Spend limits work only if this account was created with the new AWS sign-up experience (Sep 2026+) on a Paid Plan; classic accounts can't use them.

PASSED (9)
 ✓ AWS Budgets
 ✓ Cost Anomaly Detection alerts
 ✓ CloudTrail multi-region trail
 ✓ Root user access keys
 ✓ Root user MFA
 ✓ SageMaker endpoints, notebooks & training jobs
 ✓ Bedrock Provisioned Throughput
 ✓ OpenSearch domains
 ✓ GPU instance quotas

TOP 3 FIXES
 1. At least one very expensive server is running.  [HIGH]
    # Confirm each one is expected. If not:
    aws ec2 stop-instances --region <REGION> --instance-ids <INSTANCE_ID>
    # Prevent recurrences: deny p*/g*/trn*/inf*/x*/*.metal/*24xlarge+ via an SCP or IAM condition on ec2:InstanceType.

 2. Servers are running in a region you don't seem to use.  [HIGH]
    # If you don't recognise these instances, treat it as a credential compromise:
    aws cloudtrail lookup-events --region <REGION> --lookup-attributes AttributeKey=EventName,AttributeValue=RunInstances --max-results 20
    # 1) deactivate the access key that launched them  2) terminate the instances
    # 3) open an AWS Support case (AWS often credits charges caused by compromise)
    # If they're expected, rerun with --expected-regions <REGION>.

 3. At least one access key can do anything in your account.  [HIGH]
    # Give humans IAM Identity Center (SSO) and give agents/workloads narrowly scoped roles. Then:
    aws iam detach-user-policy --user-name <USER> --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
    # or deactivate the key:
    aws iam update-access-key --user-name <USER> --access-key-id <KEY_ID> --status Inactive

Prices are approximate us-east-1 on-demand list prices (2026-12). Read-only scan; nothing was changed.
───
This was a one-time check. We're building the weekly version: your bill in plain English by email, plus an early alert when something expensive starts. Hear when it's ready: https://burnalarm.com/?s=scanner
```

</details>

The same report is available as Markdown (`--format markdown`, ready to paste into an issue or PR) and as
JSON (`--format json`).

---

## How it explains your bill

- It compares this month so far with the same days last month. In the first four days of a month, it compares the last two full months instead.
- It leaves out the last two days, because AWS is still adding up their costs. Something you started today won't be in the bill yet, but the checks below can still find it.
- The amounts are before tax, credits and refunds, so they show what your account uses. If AWS took off any credits or refunds, the line under the total says how much, and what's left to pay before tax.
- Cost Explorer's own page subtracts credits and refunds unless you filter them out, so its total can be lower than the first one here.
- In the management account of an AWS Organization, it covers every account in the organization.
- It never changes your score. If the bill can't be read, the report says why and the checks run as usual.

To leave the bill out, use `--no-bill`.

---

## What it checks

23 checks in six groups. Each has a severity, an explanation of why it matters in dollars, and a concrete fix (a CLI command or a console path).

| Check ID | Severity | What it looks for |
|---|---|---|
| **Cost guardrails** | | |
| `budgets.none` | HIGH | No AWS Budgets, or no *cost* budget. |
| `ce.anomaly_detection` | MEDIUM | No Cost Anomaly Detection monitor, or a monitor with no alert subscription (so nobody is told). |
| `ai.cost_budgets` | MEDIUM | Bedrock used recently but no AI/Bedrock budget. Points you to **AWS AI cost governance** (launched Dec 2026, free). |
| **Visibility & detection** | | |
| `cloudtrail.multi_region` | HIGH | No multi-region trail that is logging management write events. |
| `guardduty.enabled` | HIGH / MEDIUM | GuardDuty off in every region, or in some. GuardDuty is what detects crypto-mining from leaked keys. |
| **Credential hygiene** | | |
| `root.access_keys` | CRITICAL | The root user has access keys. |
| `root.mfa` | HIGH | The root user has no MFA. |
| `iam.old_access_keys` | MEDIUM | Active access keys older than 90 days (`--key-age-days`). |
| `iam.admin_keys` | HIGH | Users with `AdministratorAccess` or `PowerUserAccess` (directly or through a group) **and** an active access key. |
| `iam.unused_keys` | LOW | Active keys never used, or unused for 90+ days. |
| **Expensive resources** | | |
| `ec2.expensive_instances` | HIGH | Running GPU/accelerator (`p*`, `g*`, `trn*`, `inf*`, `dl*`), high-memory (`x*`, `u-*`), `*.metal`, 24xlarge+ or >$3/h instances in any region, with $/h and $/month. |
| `ec2.unexpected_regions` | HIGH / CRITICAL | Instances in a region where the account otherwise has nothing (default VPC only, no databases). This is the classic leaked-key pattern; CRITICAL if any of them are GPUs. |
| `sagemaker.running` | MEDIUM / HIGH | InService endpoints (with instance type and count), notebook instances and in-progress training jobs. |
| `bedrock.provisioned_throughput` | HIGH | Provisioned Throughput billing hourly (lower-bound estimate per model unit). |
| `opensearch.domains` | INFO | OpenSearch domains and their 24/7 instance cost. |
| **Idle & waste** | | |
| `rds.idle_instances` | MEDIUM | RDS instances with zero connections for 7 days. Every other instance is listed too, marked as in use or as one we can't tell about (Neptune doesn't report connections). |
| `vpc.nat_gateways` | MEDIUM | NAT gateways with no traffic for 7 days. Busy ones show their ~$33/mo baseline. |
| `ebs.unattached_volumes` | LOW / MEDIUM | Unattached volumes, with monthly cost (MEDIUM above $100/mo). |
| `ec2.idle_elastic_ips` | LOW | Unassociated Elastic IPs ($3.65/mo each). |
| `ebs.old_snapshots` | LOW | Snapshots older than 180 days (`--snapshot-age-days`). Shows an upper-bound monthly cost. |
| **Blast radius** | | |
| `quotas.gpu` | LOW | "Running On-Demand P" or "G and VT" instance quotas above 64 vCPUs. That quota is the only ceiling on what a leaked key can launch. |
| `regions.enabled_vs_used` | LOW / INFO | Opt-in regions that are enabled but unused, plus an enabled-vs-used summary. |
| `account.spend_limits` | INFO | Whether AWS's Sep 2026 **spend limits** can even apply to you. They don't once Organizations is enabled, and classic accounts never get them. |

Dollar figures come from a small embedded price table (approximate us-east-1 on-demand list prices, `PRICES_AS_OF` in [`src/prices.ts`](src/prices.ts)). They are labelled as estimates everywhere. Common RDS, Aurora, Neptune and DocumentDB instances use their own list prices, without I/O or shared storage. Other managed-service prices (SageMaker, OpenSearch, less common databases) are approximated from EC2 equivalents. PRs that refresh the table are very welcome.

---

## Usage

```bash
# Every enabled region (default), colored text report
npx @burnalarm/check

# Markdown for a GitHub issue, with resource IDs hashed
npx @burnalarm/check --format markdown --redact > bill-shock-report.md

# JSON for CI; fail the build if the grade drops below C
npx @burnalarm/check --format json --fail-under C > report.json

# Only some regions / checks
npx @burnalarm/check --region-scan us-east-1,eu-west-1
npx @burnalarm/check --region-scan home --checks budgets.none,root.mfa,ec2.expensive_instances

# You really do run things in ap-southeast-3? Tell it.
npx @burnalarm/check --expected-regions ap-southeast-3

npx @burnalarm/check --list-checks
```

| Option | Meaning |
|---|---|
| `--region-scan all\|home\|R1,R2` | Regions to scan (default `all` enabled regions). |
| `--home-region R` | Region for global APIs (default: your profile/CloudShell region, else `us-east-1`). |
| `--expected-regions R1,R2` | Regions you use on purpose; suppresses `ec2.unexpected_regions` for them. |
| `--format text\|json\|markdown` | Output format. `-o FILE` writes to a file. |
| `--fail-under GRADE\|SCORE` | Exit `3` if the score is below a grade (`A`–`F`) or a number (`0`–`100`). |
| `--checks` / `--skip` | Comma-separated check IDs to run or skip. With `--checks`, the bill is left out. |
| `--no-bill` | Leave out the bill. |
| `--redact` | Hash resource IDs, names and IPs, and leave out the bill (handy for public issues). |
| `--show-account-id` | Print the full account ID (masked as `1234••••9012` by default). |
| `--no-cta` | Hide the one-line BurnAlarm footer. |
| `--color auto\|always\|never` | Color follows the TTY by default and honours `NO_COLOR` / `FORCE_COLOR`. |
| `--profile NAME` | Use a named AWS profile. |

**Exit codes:** `0` scan completed · `1` runtime error (no or invalid credentials) · `2` bad arguments · `3` score below `--fail-under`.

### In CI (GitHub Actions + OIDC)

```yaml
- uses: aws-actions/configure-aws-credentials@v4
  with:
    role-to-assume: arn:aws:iam::<ACCOUNT_ID>:role/burnalarm-check-readonly   # has iam-policy.json attached
    aws-region: us-east-1
- uses: actions/setup-node@v4
  with:
    node-version: 24
- run: npx --yes @burnalarm/check@0.2.2 --format markdown --no-bill --no-cta --fail-under C >> "$GITHUB_STEP_SUMMARY"
```

`--no-bill` keeps your spending out of the build summary, which anyone can read in a public repository. Add `--redact` there too, to hide resource names.

Pin an exact version in automation, so a new release can't change your build without you choosing it.

---

## Permissions

In CloudShell you usually already have enough access. Anything the scanner can't read is marked
**skipped**, with the missing permission named. A skipped check never lowers your score.

For a dedicated least-privilege role, attach [`iam-policy.json`](iam-policy.json). It contains only
`Describe*`/`List*`/`Get*`/`View*` actions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BurnAlarmCheckCostGuardrails",
      "Effect": "Allow",
      "Action": [
        "budgets:ViewBudget",
        "ce:GetAnomalyMonitors",
        "ce:GetAnomalySubscriptions",
        "ce:GetCostAndUsage",
        "organizations:DescribeOrganization"
      ],
      "Resource": "*"
    },
    {
      "Sid": "BurnAlarmCheckDetection",
      "Effect": "Allow",
      "Action": [
        "cloudtrail:DescribeTrails",
        "cloudtrail:GetTrailStatus",
        "cloudtrail:GetEventSelectors",
        "guardduty:ListDetectors",
        "guardduty:GetDetector"
      ],
      "Resource": "*"
    },
    {
      "Sid": "BurnAlarmCheckIam",
      "Effect": "Allow",
      "Action": [
        "iam:GetAccountSummary",
        "iam:ListUsers",
        "iam:ListAccessKeys",
        "iam:GetAccessKeyLastUsed",
        "iam:ListAttachedUserPolicies",
        "iam:ListGroupsForUser",
        "iam:ListAttachedGroupPolicies"
      ],
      "Resource": "*"
    },
    {
      "Sid": "BurnAlarmCheckResources",
      "Effect": "Allow",
      "Action": [
        "ec2:DescribeRegions",
        "ec2:DescribeInstances",
        "ec2:DescribeVpcs",
        "ec2:DescribeVolumes",
        "ec2:DescribeAddresses",
        "ec2:DescribeNatGateways",
        "ec2:DescribeSnapshots",
        "rds:DescribeDBInstances",
        "sagemaker:ListEndpoints",
        "sagemaker:DescribeEndpoint",
        "sagemaker:DescribeEndpointConfig",
        "sagemaker:ListNotebookInstances",
        "sagemaker:ListTrainingJobs",
        "bedrock:ListProvisionedModelThroughputs",
        "es:ListDomainNames",
        "es:DescribeDomains",
        "cloudwatch:ListMetrics",
        "cloudwatch:GetMetricStatistics",
        "servicequotas:GetServiceQuota"
      ],
      "Resource": "*"
    }
  ]
}
```

The AWS managed `ReadOnlyAccess` policy covers everything too.

**If the bill is missing**, check two things. Your login needs `ce:GetCostAndUsage`. And in some accounts, the owner (the root user) must first [let IAM users and roles see billing](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/control-access-billing.html#ControllingAccessWebsite-Activate).

---

## How the score works

- The score starts at 100. Each **failing** check multiplies it by `1 − weight`: CRITICAL 0.30, HIGH 0.15, MEDIUM 0.07, LOW 0.03, INFO 0.
- Any CRITICAL finding caps the score at 64 (grade D at best).
- Grades: **A** ≥ 90 · **B** ≥ 80 · **C** ≥ 70 · **D** ≥ 60 · **F** < 60.
- Skipped checks, errors and "worth a look" items don't change the score.

"$ running on flagged resources" adds up the estimated monthly cost of resources behind failing checks. It's what you'd save, or stop risking, by fixing them.

---

## Why this exists

AWS's own alerts mostly work from billing data, so they can arrive up to about a day after the spending starts:

- **AWS Budgets** updates [up to three times a day](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html), and alerts only when your total or forecast spend crosses a limit.
- **Cost Anomaly Detection** can take [up to 24 hours](https://docs.aws.amazon.com/cost-management/latest/userguide/manage-ad.html), and needs 10 days of history before it can judge a service you haven't used before.
- **AI cost budgets** (December 2026) are the exception. They [alert within minutes](https://docs.aws.amazon.com/cost-management/latest/userguide/create-ai-cost-budget.html), and can block Bedrock from an AWS Organizations management account. They cover Bedrock tokens, Kiro and AWS Quick, not servers or databases.

Switch them on: they're good backstops. But a day can be expensive:

- **$6,531 in about a day.** An AI agent kept re-applying its CloudFormation template and duplicated its servers. The owner found out when their card was charged. AWS later reduced the bill to $1,894. ([InfoQ, Jul 2026](https://infoq.com/news/2026/07/ai-agents-billing-guardrails/))
- **$14,000 in one day.** Someone stole a three-person agency's access keys and ran Claude on Bedrock. (Same article.) This was before AI cost budgets, which are built for this kind of spending, if you've set one up.
- **Miners running within 10 minutes.** AWS's security team described a campaign using stolen credentials that had crypto miners running about 10 minutes after first getting in. ([AWS Security Blog](https://aws.amazon.com/blogs/security/cryptomining-campaign-targeting-amazon-ec2-and-amazon-ecs/))

This scan looks for the gaps that let bills like these happen: missing alerts, old or over-powered keys, and expensive things already running.

---

## FAQ

**Does it change anything in my account?**
No. Every API call goes through a guard that raises an error, before any request is sent, for anything that isn't `Describe*`/`List*`/`Get*`/`Lookup*`. The test suite checks this against real AWS SDK clients.

**Does any data leave my account?**
No. The scanner talks only to AWS APIs from wherever you run it, and prints to your terminal. It has no telemetry and makes no network calls to anyone but AWS.

**Does it cost anything to run?**
About $0.05. AWS charges $0.01 for each Cost Explorer request, and a scan usually makes five: three for the bill, and two for the anomaly-alert check. A very large bill can take a few more, up to $0.13 in total. `--no-bill` brings it down to $0.02. A few CloudWatch `GetMetricStatistics` calls cost fractions of a cent.

**Will it print my secrets?**
No. It never reads secret keys. Access key IDs are shown as `AKIA…WXYZ`, and the account ID is masked unless you pass `--show-account-id`. Use `--redact` to hash resource IDs and names, and leave out your bill, before posting a report publicly.

**Is running it with `npx` safe?**
`npx` downloads the package from npm and runs it. The package holds only the compiled code from [`src/`](src), unminified, plus `iam-policy.json`. Its dependencies are the official `@aws-sdk/*` clients. To read exactly what will run before running it:
`npm pack @burnalarm/check@0.2.2 && tar xzf burnalarm-check-0.2.2.tgz && less package/dist/*.js`.
Pin a version (`npx @burnalarm/check@0.2.2`) for automation.

**Why the `@`?**
`@burnalarm` is the project's npm scope, which only the project can publish to. Type it as shown: without the `@`, npm reads `burnalarm/check` as the address of a GitHub repository and fetches that instead.

**What's left on disk afterwards?**
npm keeps a copy in `~/.npm` (about 170 MB, almost all of it the AWS SDK), so the next run starts instantly. CloudShell's home directory holds 1 GB. To free the space, run `rm -rf ~/.npm/_npx`, or keep it out of your home directory from the start with `npx --yes --cache /tmp/npm @burnalarm/check`.

**What are the `npm notice` lines?**
npm suggesting a newer version of npm itself. They're harmless. To hide them: `npx --yes --no-update-notifier @burnalarm/check`.

**It flagged a region I use on purpose.**
Pass `--expected-regions eu-west-1`. A region with a non-default VPC or an RDS instance counts as "used" automatically.

**Which Node.js versions are supported?**
Node.js 22 or newer. CloudShell has Node.js 24. It's tested on 22 and 24.

**AWS Organizations / many accounts?**
Run it once per account; it's a single, fast call in each. The JSON output makes aggregating results easy. 

**What about AWS's own spend limits and AI cost governance?**
Use them where you can. `account.spend_limits` tells you whether spend limits can apply (they're removed once Organizations is enabled), and `ai.cost_budgets` nudges you to set up the free AI cost governance. Neither covers GPU EC2, SageMaker, NAT gateways, RDS or leaked keys launching instances in unused regions. That gap is why this tool exists.

**A finding looks wrong.**
Open a [false-positive issue](https://github.com/burnalarm/check/issues/new?template=false_positive.yml) with `--format markdown --redact` output.

---

## After the scan

This tool explains your bill *once*. It doesn't watch what happens next.

We're working on a service that would: a short weekly email like the bill section above, even when nothing is wrong, plus an early alert when something expensive starts. You'd install it in your own AWS account, and it would send us a summary to write the emails from. You wouldn't give us a login or a role. It isn't available yet. If that would help you, [join the waitlist](https://burnalarm.com/?s=scanner) and tell us what confuses you most about your bill.

---

## Contributing

New checks, price-table refreshes and false-positive fixes are all welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © The BurnAlarm Authors. "AWS" and related marks belong to Amazon.com, Inc. or its affiliates. This project is not affiliated with or endorsed by AWS.
