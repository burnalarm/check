// The checks. Each returns an Outcome; the scan turns it into a Finding.
import { GetAnomalyMonitorsCommand, GetAnomalySubscriptionsCommand } from "@aws-sdk/client-cost-explorer";
import type { Budget } from "@aws-sdk/client-budgets";
import { DescribeTrailsCommand, GetEventSelectorsCommand, GetTrailStatusCommand, type GetEventSelectorsCommandOutput } from "@aws-sdk/client-cloudtrail";
import { age, ageDays, hourly, maskKey, number, usd } from "./format.ts";
import * as inv from "./inventory.ts";
import {
  BEDROCK_PT_MIN_HOURLY_PER_UNIT, databaseHourly, ebsMonthly, ec2Hourly, GPU_FAMILY, HOURS_PER_MONTH, isExpensiveInstance, NAT_HOURLY, NAT_PER_GB,
  OPENSEARCH_MULTIPLIER, prefixedHourly, PUBLIC_IPV4_HOURLY, RDS_STORAGE_GB_MONTH, SAGEMAKER_MULTIPLIER, SNAPSHOT_GB_MONTH,
} from "./prices.ts";
import { isCostExplorerOff, RegionSweep, SkipCheck, type Scanner } from "./scanner.ts";

export const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"] as const;
export type Severity = (typeof SEVERITIES)[number];
export type Status = "FAIL" | "PASS" | "INFO" | "SKIPPED" | "ERROR";

export interface Outcome {
  status: Status;
  summary: string;
  resources?: string[];
  monthlyUsd?: number;
  severity?: Severity;
  notes?: string[];
  lowerBound?: boolean;
}

export interface Check {
  id: string;
  title: string;
  category: string;
  severity: Severity;
  plain: string; // what a failing check means, for someone who doesn't know AWS
  why: string;
  fix: string;
  run: (sc: Scanner) => Promise<Outcome>;
}

const GUARDRAILS = "Cost guardrails";
const DETECTION = "Visibility & detection";
const CREDENTIALS = "Credential hygiene";
const EXPENSIVE = "Expensive resources";
const WASTE = "Idle & waste";
const BLAST = "Blast radius";

const ADMIN_POLICY_SUFFIXES = [":aws:policy/AdministratorAccess", ":aws:policy/PowerUserAccess"];
const AI_BUDGET = /(bedrock|claude|anthropic|kiro|genai|gen-ai|llm|\bai\b|[-_ ]ai[-_ ]|^ai[-_ ]|[-_ ]ai$)/i;
const GPU_QUOTA_WARN_VCPUS = 64;

const fail = (summary: string, extra: Omit<Outcome, "status" | "summary"> = {}): Outcome => ({ status: "FAIL", summary, ...extra });
const pass = (summary: string, extra: Omit<Outcome, "status" | "summary"> = {}): Outcome => ({ status: "PASS", summary, ...extra });
const info = (summary: string, extra: Omit<Outcome, "status" | "summary"> = {}): Outcome => ({ status: "INFO", summary, ...extra });
const sorted = (items: string[]) => [...items].sort();

/** Every page of a call that uses NextPageToken but has no paginator, up to 100 pages. */
async function allPages<P extends { NextPageToken?: string }, T>(call: (token?: string) => Promise<P>, pick: (page: P) => T[] | undefined): Promise<T[]> {
  const items: T[] = [];
  let token: string | undefined;
  for (let i = 0; i < 100; i++) {
    const page = await call(token);
    items.push(...(pick(page) ?? []));
    token = page.NextPageToken;
    if (!token) break;
  }
  return items;
}

// ---- cost guardrails --------------------------------------------------------------------

async function budgets(sc: Scanner): Promise<Outcome> {
  const all = await inv.budgets(sc);
  const cost = all.filter((b) => (b.BudgetType ?? "COST") === "COST");
  if (!all.length) return fail("No AWS Budgets exist in this account.");
  if (!cost.length) return fail(`${all.length} budget(s) exist, but none is a COST budget.`, { resources: all.map((b) => sc.rid(b.BudgetName)) });
  return pass(`${cost.length} cost budget(s) configured.`, { resources: cost.map((b) => sc.rid(b.BudgetName)) });
}

async function anomaly(sc: Scanner): Promise<Outcome> {
  const ce = sc.client("ce", "us-east-1");
  const monitors = await allPages((NextPageToken) => ce.send(new GetAnomalyMonitorsCommand({ NextPageToken })), (p) => p.AnomalyMonitors)
    .catch((error: unknown) => {
      if (isCostExplorerOff(error)) {
        throw new SkipCheck("Cost Explorer isn't switched on in this account yet. Open it once in the Billing and Cost Management console, then scan again a day later.");
      }
      throw error;
    });
  if (!monitors.length) return fail("No Cost Anomaly Detection monitors exist.");
  const subscriptions = await allPages((NextPageToken) => ce.send(new GetAnomalySubscriptionsCommand({ NextPageToken })), (p) => p.AnomalySubscriptions);
  if (!subscriptions.length) {
    return fail(`${monitors.length} anomaly monitor(s) exist, but no alert subscription, so nobody is notified.`,
      { resources: monitors.map((m) => sc.rid(m.MonitorName)) });
  }
  return pass(`${monitors.length} monitor(s) and ${subscriptions.length} alert subscription(s).`);
}

export function isAiBudget(budget: Budget): boolean {
  if (AI_BUDGET.test(budget.BudgetName ?? "")) return true;
  const filters = JSON.stringify({ f: budget.CostFilters ?? {}, e: budget.FilterExpression ?? {} }).toLowerCase();
  return ["bedrock", "claude", "anthropic", "kiro", "amazon q"].some((word) => filters.includes(word));
}

async function aiBudgets(sc: Scanner): Promise<Outcome> {
  const ai = (await inv.budgets(sc)).filter(isAiBudget);
  const usage = await inv.bedrockUsage(sc);
  const usedIn = usage.entries().filter(([, used]) => used).map(([region]) => region);
  if (ai.length) return pass("AI/Bedrock budget(s) found.", { resources: ai.map((b) => sc.rid(b.BudgetName)) });
  if (usedIn.length) return fail(`Bedrock was invoked recently in ${usedIn.join(", ")} but no AI/Bedrock budget exists.`, { notes: usage.notes() });
  return info("No recent Bedrock usage detected and no AI budget. Add one before you (or an agent) start using Bedrock.", {
    notes: [...usage.notes(), "AI budgets created through AI cost governance may not be detectable via the Budgets API yet."],
  });
}

// ---- visibility & detection ---------------------------------------------------------------

/** True if the trail records management events that change things. */
export function logsManagementWrites(selectors: Pick<GetEventSelectorsCommandOutput, "EventSelectors" | "AdvancedEventSelectors">): boolean {
  for (const s of selectors.EventSelectors ?? []) {
    if ((s.IncludeManagementEvents ?? true) && ["All", "WriteOnly"].includes(s.ReadWriteType ?? "All")) return true;
  }
  for (const advanced of selectors.AdvancedEventSelectors ?? []) {
    const field = (name: string) => advanced.FieldSelectors?.find((f) => f.Field === name);
    if (!(field("eventCategory")?.Equals ?? []).includes("Management")) continue;
    const readOnly = field("readOnly")?.Equals ?? [];
    if (readOnly.length === 1 && readOnly[0] === "true") continue;
    return true;
  }
  return false;
}

async function cloudtrail(sc: Scanner): Promise<Outcome> {
  const trails = (await sc.client("cloudtrail").send(new DescribeTrailsCommand({ includeShadowTrails: true }))).trailList ?? [];
  const good: string[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  for (const trail of trails) {
    const name = trail.Name ?? trail.TrailARN ?? "?";
    if (!trail.IsMultiRegionTrail) {
      problems.push(`${sc.rid(name)}: single-region`);
      continue;
    }
    const client = sc.client("cloudtrail", trail.HomeRegion || sc.options.homeRegion);
    const arn = trail.TrailARN ?? name;
    let status, selectors;
    try {
      status = await client.send(new GetTrailStatusCommand({ Name: arn }));
      selectors = await client.send(new GetEventSelectorsCommand({ TrailName: arn }));
    } catch (error) {
      if (!trail.IsOrganizationTrail) throw error;
      good.push(`${sc.rid(name)} (organization trail)`);
      notes.push("Organization trail status isn't visible from a member account; assumed logging.");
      continue;
    }
    if (!status.IsLogging) problems.push(`${sc.rid(name)}: logging is stopped`);
    else if (!logsManagementWrites(selectors)) problems.push(`${sc.rid(name)}: not logging management write events`);
    else good.push(sc.rid(name));
  }
  if (good.length) return pass(`Multi-region trail(s) logging management events: ${good.join(", ")}.`, { notes });
  return fail(trails.length ? "No active multi-region trail logs management events." : "No CloudTrail trails exist.", { resources: problems, notes });
}

async function guardduty(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.guardDuty(sc);
  sweep.require("guardduty:ListDetectors");
  const off = sweep.entries().filter(([, enabled]) => !enabled).map(([region]) => region);
  const notes = sweep.notes();
  if (!off.length) return pass(`GuardDuty is enabled in all ${sweep.ok.size} scanned regions.`, { notes });
  if (off.length === sweep.ok.size) return fail(`GuardDuty is disabled in every scanned region (${off.length}).`, { severity: "HIGH", resources: off, notes });
  return fail(`GuardDuty is disabled in ${off.length} of ${sweep.ok.size} regions.`, { severity: "MEDIUM", resources: off, notes });
}

// ---- credential hygiene ---------------------------------------------------------------------

async function rootKeys(sc: Scanner): Promise<Outcome> {
  if ((await inv.accountSummary(sc)).AccountAccessKeysPresent) return fail("The root user has active access keys.");
  return pass("The root user has no access keys.");
}

async function rootMfa(sc: Scanner): Promise<Outcome> {
  if ((await inv.accountSummary(sc)).AccountMFAEnabled) return pass("The root user has MFA enabled.");
  const notes: string[] = [];
  try {
    if ((await inv.organization(sc)) !== null) {
      notes.push("If your organization uses centralized root access management (root credentials "
        + "removed for member accounts), this finding is expected and you can ignore it.");
    }
  } catch {
    // Not being able to tell is fine here.
  }
  return fail("The root user does not have MFA enabled.", { notes });
}

const activeKeys = async (sc: Scanner) =>
  (await inv.iamUsers(sc)).flatMap((user) => user.keys.filter((k) => k.status === "Active").map((key) => ({ user, key })));

async function oldKeys(sc: Scanner): Promise<Outcome> {
  const limit = sc.options.keyAgeDays;
  const old: string[] = [];
  for (const { user, key } of await activeKeys(sc)) {
    const days = ageDays(key.created, sc.now);
    if (days !== undefined && days > limit) old.push(`${sc.rid(user.name)} (key ${maskKey(key.id)}, ${age(days)} old)`);
  }
  if (old.length) return fail(`${old.length} active access key(s) older than ${limit} days.`, { resources: sorted(old) });
  return pass(`No active access keys older than ${limit} days.`);
}

async function adminKeys(sc: Scanner): Promise<Outcome> {
  const users = await inv.iamUsers(sc);
  const unknown = users.filter((u) => u.policies === null);
  const flagged: string[] = [];
  for (const user of users) {
    const admin = (user.policies ?? []).filter((p) => ADMIN_POLICY_SUFFIXES.some((s) => p.endsWith(s))).map((p) => p.split("/").at(-1)!);
    const active = user.keys.filter((k) => k.status === "Active");
    if (admin.length && active.length) {
      flagged.push(`${sc.rid(user.name)} (${sorted([...new Set(admin)]).join("+")}; ${active.length} active key(s): ${active.map((k) => maskKey(k.id)).join(", ")})`);
    }
  }
  const notes: string[] = [];
  if (unknown.length) {
    if (unknown.length === users.length) throw new SkipCheck("Access denied listing attached policies (iam:ListAttachedUserPolicies).");
    notes.push(`Couldn't read policies for ${unknown.length} user(s).`);
  }
  if (flagged.length) return fail(`${flagged.length} admin-level user(s) with active access keys.`, { resources: flagged, notes });
  return pass("No admin-level IAM users have active access keys.", { notes });
}

async function unusedKeys(sc: Scanner): Promise<Outcome> {
  const stale: string[] = [];
  for (const { user, key } of await activeKeys(sc)) {
    if (key.lastUsed === "unknown") continue;
    const createdAge = ageDays(key.created, sc.now) || 0;
    if (key.lastUsed === undefined) {
      if (createdAge > 7) stale.push(`${sc.rid(user.name)} (key ${maskKey(key.id)}, never used, created ${age(createdAge)} ago)`);
      continue;
    }
    const usedAge = ageDays(key.lastUsed, sc.now);
    if (usedAge !== undefined && usedAge > 90) stale.push(`${sc.rid(user.name)} (key ${maskKey(key.id)}, last used ${age(usedAge)} ago)`);
  }
  if (stale.length) return fail(`${stale.length} active key(s) unused for 90+ days or never used.`, { resources: stale });
  return pass("Every active access key has been used in the last 90 days.");
}

// ---- expensive resources ----------------------------------------------------------------------

function instanceLine(sc: Scanner, region: string, instance: inv.Instance): { line: string; monthly?: number } {
  const { price } = ec2Hourly(instance.type);
  const monthly = price === undefined ? undefined : price * HOURS_PER_MONTH;
  const name = instance.name ? ` Name=${sc.rid(instance.name)}` : "";
  const spot = instance.spot ? " spot" : "";
  const line = `${region}  ${sc.rid(instance.id)}  ${instance.type}${spot}  up ${age(ageDays(instance.launch, sc.now))}  ${hourly(price)} (${usd(monthly)}/mo)${name}`;
  return { line, monthly };
}

async function expensiveInstances(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.instances(sc);
  sweep.require("ec2:DescribeInstances");
  const lines: string[] = [];
  let total = 0, gpu = 0;
  for (const [region, instances] of sweep.entries()) {
    for (const instance of instances) {
      const reason = isExpensiveInstance(instance.type);
      if (!reason) continue;
      const { line, monthly } = instanceLine(sc, region, instance);
      lines.push(`${line}  [${reason}]`);
      total += monthly ?? 0;
      if (reason === "GPU/accelerator") gpu++;
    }
  }
  if (lines.length) {
    return fail(`${lines.length} expensive instance(s) running (${gpu} GPU/accelerator).`, { resources: lines, monthlyUsd: total, notes: sweep.notes() });
  }
  return pass("No GPU, high-memory or 24xlarge+ instances running.", { notes: sweep.notes() });
}

async function unexpectedRegions(sc: Scanner): Promise<Outcome> {
  const instances = await inv.instances(sc);
  instances.require("ec2:DescribeInstances");
  const vpcs = await inv.vpcs(sc);
  const rds = await inv.databases(sc);
  const primary = new Set([sc.options.homeRegion, ...sc.options.expectedRegions]);
  for (const [region, list] of vpcs.entries()) if (list.some((v) => !v.default)) primary.add(region);
  for (const [region, list] of rds.entries()) if (list.length) primary.add(region);
  const populated = instances.entries().filter(([, list]) => list.length);
  if (populated.length && !populated.some(([region]) => primary.has(region))) {
    // Nothing marks a primary region, so treat the busiest region as primary.
    primary.add(populated.reduce((best, entry) => (entry[1].length > best[1].length ? entry : best))[0]);
  }
  const flagged: string[] = [];
  const lines: string[] = [];
  let total = 0, critical = false;
  for (const [region, list] of populated) {
    if (primary.has(region) || !vpcs.ok.has(region)) continue;
    flagged.push(region);
    for (const instance of list) {
      const { line, monthly } = instanceLine(sc, region, instance);
      lines.push(line);
      total += monthly ?? 0;
      if (isExpensiveInstance(instance.type)) critical = true;
    }
  }
  const notes = instances.notes();
  if (flagged.length) {
    notes.push(`Primary regions inferred: ${sorted([...primary]).join(", ")}.`);
    return fail(`${lines.length} instance(s) running in ${flagged.length} region(s) with no other footprint: ${flagged.join(", ")}.`,
      { severity: critical ? "CRITICAL" : "HIGH", resources: lines, monthlyUsd: total, notes });
  }
  return pass("No instances found in otherwise-unused regions.", { notes });
}

async function sagemaker(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.sagemaker(sc);
  sweep.require("sagemaker:ListEndpoints");
  const lines: string[] = [];
  let total = 0, gpu = false;
  for (const [region, data] of sweep.entries()) {
    for (const endpoint of data.endpoints) {
      if (!endpoint.variants.length) lines.push(`${region}  endpoint ${sc.rid(endpoint.name)}  (serverless or unknown instance type)`);
      for (const variant of endpoint.variants) {
        const price = prefixedHourly(variant.type, "ml.", "", SAGEMAKER_MULTIPLIER);
        const monthly = price === undefined ? undefined : price * HOURS_PER_MONTH * (variant.count || 1);
        total += monthly ?? 0;
        gpu ||= GPU_FAMILY.test(variant.type.slice(3));
        lines.push(`${region}  endpoint ${sc.rid(endpoint.name)}  ${variant.type} x${variant.count}  ${usd(monthly)}/mo`);
      }
    }
    for (const notebook of data.notebooks) {
      const price = prefixedHourly(notebook.type ?? "", "ml.", "", SAGEMAKER_MULTIPLIER);
      const monthly = price === undefined ? undefined : price * HOURS_PER_MONTH;
      total += monthly ?? 0;
      gpu ||= GPU_FAMILY.test((notebook.type ?? "").slice(3));
      lines.push(`${region}  notebook ${sc.rid(notebook.name)}  ${notebook.type}  ${usd(monthly)}/mo`);
    }
    for (const job of data.training) lines.push(`${region}  training job ${sc.rid(job)}  (in progress)`);
  }
  if (lines.length) {
    return fail(`${lines.length} SageMaker resource(s) running${gpu ? ", including GPU instances" : ""}.`,
      { severity: gpu ? "HIGH" : "MEDIUM", resources: lines, monthlyUsd: total, notes: sweep.notes() });
  }
  return pass("No SageMaker endpoints, notebooks or training jobs running.", { notes: sweep.notes() });
}

async function bedrockPt(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.bedrockThroughput(sc);
  if (!sweep.ok.size && !sweep.denied.length && !sweep.errors.size) return pass("Bedrock isn't available in any scanned region.");
  sweep.require("bedrock:ListProvisionedModelThroughputs");
  const lines: string[] = [];
  let total = 0;
  for (const [region, items] of sweep.entries()) {
    for (const pt of items) {
      const units = pt.modelUnits || 1;
      const monthly = BEDROCK_PT_MIN_HOURLY_PER_UNIT * units * HOURS_PER_MONTH;
      total += monthly;
      lines.push(`${region}  ${sc.rid(pt.provisionedModelName)}  ${units} model unit(s)  commitment=${pt.commitmentDuration ?? "none"}  ${usd(monthly, true)}/mo`);
    }
  }
  if (lines.length) {
    return fail(`${lines.length} Provisioned Throughput purchase(s) billing hourly.`,
      { resources: lines, monthlyUsd: total, lowerBound: true, notes: sweep.notes() });
  }
  return pass("No Bedrock Provisioned Throughput found.", { notes: sweep.notes() });
}

async function opensearch(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.openSearchDomains(sc);
  sweep.require("es:ListDomainNames");
  const lines: string[] = [];
  let total = 0;
  for (const [region, domains] of sweep.entries()) {
    for (const domain of domains) {
      const config = domain.ClusterConfig ?? {};
      const type = config.InstanceType ?? "", count = config.InstanceCount || 1;
      let monthly = (prefixedHourly(type, "", ".search", OPENSEARCH_MULTIPLIER) || 0) * count * HOURS_PER_MONTH;
      if (config.DedicatedMasterEnabled) {
        const master = prefixedHourly(config.DedicatedMasterType ?? "", "", ".search", OPENSEARCH_MULTIPLIER) || 0;
        monthly += master * (config.DedicatedMasterCount || 0) * HOURS_PER_MONTH;
      }
      total += monthly;
      lines.push(`${region}  ${sc.rid(domain.DomainName)}  ${type} x${count}  ${usd(monthly)}/mo`);
    }
  }
  if (lines.length) {
    return info(`${lines.length} OpenSearch domain(s), roughly ${usd(total)}/mo in instances.`, { resources: lines, monthlyUsd: total, notes: sweep.notes() });
  }
  return pass("No OpenSearch domains.", { notes: sweep.notes() });
}

// ---- idle & waste ------------------------------------------------------------------------------

async function rds(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.databases(sc);
  sweep.require("rds:DescribeDBInstances");
  const idle: string[] = [], others: string[] = [];
  let idleTotal = 0, allTotal = 0, idleUnpriced = false, unpriced = false, unknown = 0;
  for (const [region, dbs] of sweep.entries()) {
    for (const db of dbs) {
      if (!["available", "backing-up", "modifying"].includes(db.DBInstanceStatus ?? "")) continue;
      const cls = db.DBInstanceClass ?? "";
      const price = databaseHourly(cls, db.Engine);
      let monthly: number | undefined;
      if (price !== undefined) {
        // Aurora, Neptune and DocumentDB share storage across a cluster, so it isn't known per instance.
        const storage = /^(aurora|neptune|docdb)/.test(db.Engine ?? "") ? 0 : (db.AllocatedStorage || 0) * RDS_STORAGE_GB_MONTH;
        monthly = (price * HOURS_PER_MONTH + storage) * (db.MultiAZ ? 2 : 1);
      }
      const id = db.DBInstanceIdentifier ?? "?";
      const line = `${region}  ${sc.rid(id)}  ${cls} ${db.Engine ?? ""}${db.MultiAZ ? " multi-AZ" : ""}  ${monthly === undefined ? "cost varies with use" : `${usd(monthly)}/mo`}`;
      const connections = await inv.metricStat(sc, region, "AWS/RDS", "DatabaseConnections", "DBInstanceIdentifier", id, "Maximum");
      allTotal += monthly ?? 0;
      unpriced ||= monthly === undefined;
      if (connections === 0) {
        idle.push(line + "  [IDLE: 0 connections in 7d]");
        idleTotal += monthly ?? 0;
        idleUnpriced ||= monthly === undefined;
      } else {
        // Neptune, for one, doesn't report connections, so don't call it idle or in use.
        if (connections === undefined) unknown++;
        others.push(line + (connections === undefined ? "  [can't tell if it's used]" : "  [in use]"));
      }
    }
  }
  if (idle.length) {
    return fail(`${idle.length} of ${idle.length + others.length} database instance(s) had zero connections in the last 7 days.`,
      { resources: [...idle, ...others], monthlyUsd: idleTotal || undefined, lowerBound: idleUnpriced && idleTotal > 0, notes: sweep.notes() });
  }
  if (others.length) {
    return info(`${others.length} database instance(s), ${allTotal ? `roughly ${usd(allTotal, unpriced)}/mo` : "cost varies with use"}; ${unknown ? `we can't tell if ${unknown} of them ${unknown === 1 ? "is" : "are"} used` : "none look idle"}.`,
      { resources: others, monthlyUsd: allTotal || undefined, lowerBound: unpriced && allTotal > 0, notes: sweep.notes() });
  }
  return pass("No RDS instances running.", { notes: sweep.notes() });
}

async function nat(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.natGateways(sc);
  sweep.require("ec2:DescribeNatGateways");
  const idle: string[] = [], busy: string[] = [];
  const perNat = NAT_HOURLY * HOURS_PER_MONTH;
  for (const [region, gateways] of sweep.entries()) {
    for (const gateway of gateways) {
      const id = gateway.NatGatewayId ?? "?";
      const sent = await inv.metricStat(sc, region, "AWS/NATGateway", "BytesOutToDestination", "NatGatewayId", id, "Sum");
      const line = `${region}  ${sc.rid(id)}  vpc ${sc.rid(gateway.VpcId)}  ${usd(perNat)}/mo + data`;
      if (sent === 0) idle.push(line + "  [no traffic in 7d]");
      else busy.push(line + (sent === undefined ? "" : `  [${number(sent / 1e9, 1)} GB out in 7d]`));
    }
  }
  if (idle.length) {
    return fail(`${idle.length} NAT gateway(s) with no traffic in 7 days (of ${idle.length + busy.length} total).`,
      { resources: [...idle, ...busy], monthlyUsd: perNat * idle.length, notes: sweep.notes() });
  }
  if (busy.length) {
    return info(`${busy.length} NAT gateway(s), ${usd(perNat * busy.length)}/mo baseline + $${NAT_PER_GB}/GB processed.`,
      { resources: busy, monthlyUsd: perNat * busy.length, notes: sweep.notes() });
  }
  return pass("No NAT gateways.", { notes: sweep.notes() });
}

async function ebs(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.volumes(sc);
  sweep.require("ec2:DescribeVolumes");
  const lines: string[] = [];
  let total = 0;
  for (const [region, volumes] of sweep.entries()) {
    for (const v of volumes) {
      const monthly = ebsMonthly(v.VolumeType ?? "gp2", v.Size ?? 0, v.Iops, v.Throughput);
      total += monthly;
      lines.push(`${region}  ${sc.rid(v.VolumeId)}  ${v.Size ?? 0} GiB ${v.VolumeType ?? "?"}  idle ${age(ageDays(v.CreateTime, sc.now))}  ${usd(monthly)}/mo`);
    }
  }
  if (lines.length) {
    return fail(`${lines.length} unattached volume(s), ${usd(total)}/mo.`,
      { severity: total >= 100 ? "MEDIUM" : "LOW", resources: lines, monthlyUsd: total, notes: sweep.notes() });
  }
  return pass("No unattached EBS volumes.", { notes: sweep.notes() });
}

async function eips(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.addresses(sc);
  sweep.require("ec2:DescribeAddresses");
  const lines: string[] = [];
  for (const [region, list] of sweep.entries()) {
    for (const a of list) {
      if (!a.AssociationId && !a.InstanceId && !a.NetworkInterfaceId) lines.push(`${region}  ${sc.rid(a.AllocationId)}  ${sc.rid(a.PublicIp)}`);
    }
  }
  if (lines.length) {
    const monthly = lines.length * PUBLIC_IPV4_HOURLY * HOURS_PER_MONTH;
    return fail(`${lines.length} unassociated Elastic IP(s), ${usd(monthly)}/mo.`, { resources: lines, monthlyUsd: monthly, notes: sweep.notes() });
  }
  return pass("No unassociated Elastic IPs.", { notes: sweep.notes() });
}

async function snapshots(sc: Scanner): Promise<Outcome> {
  const limit = sc.options.snapshotAgeDays;
  const sweep = await inv.snapshots(sc);
  sweep.require("ec2:DescribeSnapshots");
  const lines: string[] = [];
  let total = 0;
  for (const [region, list] of sweep.entries()) {
    const old = list.filter((s) => (ageDays(s.StartTime, sc.now) || 0) > limit);
    if (!old.length) continue;
    const gb = old.reduce((sum, s) => sum + (s.VolumeSize || 0), 0);
    const monthly = gb * SNAPSHOT_GB_MONTH;
    total += monthly;
    lines.push(`${region}  ${old.length} snapshot(s) older than ${limit}d  ${number(gb)} GiB  up to ${usd(monthly)}/mo`);
  }
  if (lines.length && total >= 1) {
    return fail(`Snapshots older than ${limit} days: up to ${usd(total)}/mo.`, { resources: lines, monthlyUsd: total, notes: sweep.notes() });
  }
  return pass(`No significant volume of snapshots older than ${limit} days.`, { notes: sweep.notes() });
}

// ---- blast radius ---------------------------------------------------------------------------------

async function gpuQuotas(sc: Scanner): Promise<Outcome> {
  const sweep = await inv.gpuQuotas(sc);
  sweep.require("servicequotas:GetServiceQuota");
  const lines: string[] = [];
  for (const [region, quotas] of sweep.entries()) {
    for (const [code, value] of Object.entries(quotas).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (value > GPU_QUOTA_WARN_VCPUS) lines.push(`${region}  ${inv.GPU_QUOTA_CODES[code]}: ${number(value)} vCPUs`);
    }
  }
  if (lines.length) return fail(`GPU quotas above ${GPU_QUOTA_WARN_VCPUS} vCPUs in ${lines.length} place(s).`, { resources: lines, notes: sweep.notes() });
  return pass(`GPU quotas are at or below ${GPU_QUOTA_WARN_VCPUS} vCPUs everywhere.`, { notes: sweep.notes() });
}

async function regions(sc: Scanner): Promise<Outcome> {
  (await inv.instances(sc)).require("ec2:DescribeInstances");
  const used = new Set<string>();
  const mark = <T,>(sweep: RegionSweep<T>, inUse: (value: T) => boolean) => {
    for (const [region, value] of sweep.entries()) if (inUse(value)) used.add(region);
  };
  mark(await inv.instances(sc), (v) => v.length > 0);
  mark(await inv.volumes(sc), (v) => v.length > 0);
  mark(await inv.vpcs(sc), (v) => v.some((x) => !x.default));
  mark(await inv.natGateways(sc), (v) => v.length > 0);
  mark(await inv.databases(sc), (v) => v.length > 0);
  const unused = sc.regions.filter((r) => !used.has(r));
  const unusedOptIn = sorted(unused.filter((r) => sc.optedInRegions.includes(r)));
  const summary = `${sc.regions.length} regions enabled, ${used.size} in use (${sorted([...used]).join(", ") || "none detected"}).`;
  if (unusedOptIn.length) return fail(`${summary} Opt-in regions enabled but unused: ${unusedOptIn.join(", ")}.`, { resources: unusedOptIn });
  return info(summary + " Consider blocking unused regions with an SCP.", { resources: [] });
}

async function spendLimits(sc: Scanner): Promise<Outcome> {
  const org = await inv.organization(sc);
  if (org !== null) {
    const role = org.MasterAccountId === sc.accountId ? "management" : "member";
    return info(`This is a ${role} account in an AWS Organization, so AWS spend limits are not available. `
      + "Use Budgets, anomaly detection and real-time alerts instead.");
  }
  return info("Not in an AWS Organization. Spend limits work only if this account was created with the new "
    + "AWS sign-up experience (Sep 2026+) on a Paid Plan; classic accounts can't use them.");
}

export const CHECKS: Check[] = [
  {
    id: "budgets.none",
    title: "AWS Budgets",
    category: GUARDRAILS,
    severity: "HIGH",
    plain: "Nothing will email you when your bill passes a limit.",
    why: `A budget is AWS's own spending alert, and the kind that only sends emails is free. Without one, the
first sign of trouble is your card statement. Budgets run on cost data that can be a day old, so they
catch a slow leak, not a sudden spike.`,
    fix: `aws budgets create-budget --account-id $(aws sts get-caller-identity --query Account --output text) \\
  --budget '{"BudgetName":"monthly-cap","BudgetLimit":{"Amount":"100","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \\
  --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":80},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"you@example.com"}]},{"Notification":{"NotificationType":"FORECASTED","ComparisonOperator":"GREATER_THAN","Threshold":100},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"you@example.com"}]}]'
# Console: Billing and Cost Management > Budgets > Create budget`,
    run: budgets,
  },
  {
    id: "ce.anomaly_detection",
    title: "Cost Anomaly Detection alerts",
    category: GUARDRAILS,
    severity: "MEDIUM",
    plain: "AWS isn't set to tell you about unusual spending.",
    why: `This free alert learns what you normally spend and flags what doesn't fit, including jumps too small
to trip a budget. It checks about three times a day on cost data that can be a day old, so expect it
to take about a day. A monitor with no subscription alerts nobody.`,
    fix: `aws ce create-anomaly-monitor --anomaly-monitor '{"MonitorName":"all-services","MonitorType":"DIMENSIONAL","MonitorDimension":"SERVICE"}'
aws ce create-anomaly-subscription --anomaly-subscription '{"SubscriptionName":"daily-anomalies","MonitorArnList":["<MONITOR_ARN_FROM_ABOVE>"],"Subscribers":[{"Type":"EMAIL","Address":"you@example.com"}],"Frequency":"DAILY","ThresholdExpression":{"Dimensions":{"Key":"ANOMALY_TOTAL_IMPACT_ABSOLUTE","Values":["25"],"MatchOptions":["GREATER_THAN_OR_EQUAL"]}}}'
# Console: Billing and Cost Management > Cost Anomaly Detection`,
    run: anomaly,
  },
  {
    id: "ai.cost_budgets",
    title: "AI spend budget (Bedrock / AI cost governance)",
    category: GUARDRAILS,
    severity: "MEDIUM",
    plain: "You use AI models on AWS, but have no spending alert just for them.",
    why: `AI costs can climb by thousands of dollars in hours: one publicly reported Bedrock bill reached $30K.
AWS's free AI cost controls (launched Dec 2026) show Bedrock, Quick and Kiro spending within minutes,
and can block new Bedrock spending. An ordinary budget that covers only Bedrock also helps, but slower.`,
    fix: `# Console: Billing and Cost Management > set up AI cost governance (free), or a Bedrock budget:
aws budgets create-budget --account-id $(aws sts get-caller-identity --query Account --output text) \\
  --budget '{"BudgetName":"ai-bedrock-monthly","BudgetLimit":{"Amount":"50","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST","CostFilters":{"Service":["Amazon Bedrock"]}}' \\
  --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":50},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"you@example.com"}]}]'
# Third-party models (e.g. Claude) can bill under their own AWS Marketplace service names; include those too.`,
    run: aiBudgets,
  },
  {
    id: "cloudtrail.multi_region",
    title: "CloudTrail multi-region trail",
    category: DETECTION,
    severity: "HIGH",
    plain: "There's no full record of who did what in your account.",
    why: `If something expensive appears, you'll want to know who started it and when. CloudTrail keeps that
record, but only a trail that covers every region keeps all of it. The first copy is free; you pay
only to store it (usually cents).`,
    fix: `# Console: CloudTrail > Trails > Create trail (multi-region is the default). Or with the CLI:
aws s3 mb s3://my-cloudtrail-logs-<ACCOUNT_ID>
# (attach the CloudTrail bucket policy, see: https://docs.aws.amazon.com/awscloudtrail/latest/userguide/create-s3-bucket-policy-for-cloudtrail.html)
aws cloudtrail create-trail --name management-events --s3-bucket-name my-cloudtrail-logs-<ACCOUNT_ID> --is-multi-region-trail
aws cloudtrail start-logging --name management-events`,
    run: cloudtrail,
  },
  {
    id: "guardduty.enabled",
    title: "GuardDuty coverage (all regions)",
    category: DETECTION,
    severity: "HIGH",
    plain: "AWS's break-in detection is off in some or all regions.",
    why: `GuardDuty watches for signs of a break-in, such as stolen keys being used or someone mining
cryptocurrency on your account, which is what's behind most $10K–$50K surprise bills. Attackers pick
regions you never look at, so it needs to be on in all of them. Small accounts usually pay a few
dollars a month, after a 30-day free trial.`,
    fix: `for r in $(aws ec2 describe-regions --query 'Regions[].RegionName' --output text); do
  aws guardduty create-detector --enable --region "$r"
done
# Organizations: delegate a GuardDuty admin account and enable auto-enable for all members.`,
    run: guardduty,
  },
  {
    id: "root.access_keys",
    title: "Root user access keys",
    category: CREDENTIALS,
    severity: "CRITICAL",
    plain: "Your account's master login has a key that can do anything.",
    why: `The root user is the account's owner, and nothing can limit what its keys do. If one leaks, whoever
has it can spend without limit in every region. AWS recommends that root have no access keys.`,
    fix: `# Sign in as the root user > account menu > Security credentials > Access keys >
# Deactivate, then Delete. (Root keys can't be managed from the CLI as a non-root user.)`,
    run: rootKeys,
  },
  {
    id: "root.mfa",
    title: "Root user MFA",
    category: CREDENTIALS,
    severity: "HIGH",
    plain: "Your account's master login is protected by a password alone.",
    why: `If someone tricks you into giving up that password, they own the account: the billing, every region
and every service. A second step at sign-in (MFA) stops them.`,
    fix: `# Sign in as the root user > account menu > Security credentials > Multi-factor authentication >
# Assign MFA device (a passkey or hardware security key is best).`,
    run: rootMfa,
  },
  {
    id: "iam.old_access_keys",
    title: "Access key age (rotation)",
    category: CREDENTIALS,
    severity: "MEDIUM",
    plain: "Some access keys (passwords for programs) haven't been changed in a long time.",
    why: `Leaked keys are the #1 cause of bills run up by strangers. Keys end up in code history, laptops,
build logs and AI agent settings, and the older one is, the more places it has been. Leaked keys have
produced public bills of $14K in a single day.`,
    fix: `# Best: replace user keys with short-lived credentials (IAM Identity Center: \`aws configure sso\`,
# or IAM roles for workloads). Otherwise rotate:
aws iam create-access-key --user-name <USER>        # deploy the new key everywhere, then:
aws iam update-access-key --user-name <USER> --access-key-id <OLD_KEY_ID> --status Inactive
aws iam delete-access-key --user-name <USER> --access-key-id <OLD_KEY_ID>`,
    run: oldKeys,
  },
  {
    id: "iam.admin_keys",
    title: "Admin-level IAM users with access keys",
    category: CREDENTIALS,
    severity: "HIGH",
    plain: "At least one access key can do anything in your account.",
    why: `If that key leaks, or an AI coding agent makes a mistake with it, nothing stops it from starting
servers that cost $1,000 an hour.`,
    fix: `# Give humans IAM Identity Center (SSO) and give agents/workloads narrowly scoped roles. Then:
aws iam detach-user-policy --user-name <USER> --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
# or deactivate the key:
aws iam update-access-key --user-name <USER> --access-key-id <KEY_ID> --status Inactive`,
    run: adminKeys,
  },
  {
    id: "iam.unused_keys",
    title: "Unused active access keys",
    category: CREDENTIALS,
    severity: "LOW",
    plain: "Some access keys still work, but nobody uses them.",
    why: `A key nobody uses is all risk and no benefit. If it leaks, no one will notice.`,
    fix: `aws iam update-access-key --user-name <USER> --access-key-id <KEY_ID> --status Inactive
# Wait a week; if nothing breaks: aws iam delete-access-key --user-name <USER> --access-key-id <KEY_ID>`,
    run: unusedKeys,
  },
  {
    id: "ec2.expensive_instances",
    title: "GPU / very large EC2 instances",
    category: EXPENSIVE,
    severity: "HIGH",
    plain: "At least one very expensive server is running.",
    why: `These cost $1 to $100+ an hour each, busy or not. They're what people forget to turn off after an
AI experiment, and what attackers start first with stolen keys.`,
    fix: `# Confirm each one is expected. If not:
aws ec2 stop-instances --region <REGION> --instance-ids <INSTANCE_ID>
# Prevent recurrences: deny p*/g*/trn*/inf*/x*/*.metal/*24xlarge+ via an SCP or IAM condition on ec2:InstanceType.`,
    run: expensiveInstances,
  },
  {
    id: "ec2.unexpected_regions",
    title: "Instances in otherwise-unused regions (leaked-key pattern)",
    category: EXPENSIVE,
    severity: "HIGH",
    plain: "Servers are running in a region you don't seem to use.",
    why: `Attackers with stolen keys start servers in regions you never use, hoping you won't look. We found
nothing else of yours in this region, such as your own network or a database, which fits that pattern.
Servers mining cryptocurrency can run up $1K–$50K before the bill arrives.`,
    fix: `# If you don't recognise these instances, treat it as a credential compromise:
aws cloudtrail lookup-events --region <REGION> --lookup-attributes AttributeKey=EventName,AttributeValue=RunInstances --max-results 20
# 1) deactivate the access key that launched them  2) terminate the instances
# 3) open an AWS Support case (AWS often credits charges caused by compromise)
# If they're expected, rerun with --expected-regions <REGION>.`,
    run: unexpectedRegions,
  },
  {
    id: "sagemaker.running",
    title: "SageMaker endpoints, notebooks & training jobs",
    category: EXPENSIVE,
    severity: "MEDIUM",
    plain: "Machine learning servers are on and charging by the hour.",
    why: `SageMaker endpoints and notebooks charge for all the time they're on, even with no traffic. A
forgotten endpoint with a GPU (ml.g5) costs about $1,000 a month.`,
    fix: `aws sagemaker delete-endpoint --region <REGION> --endpoint-name <NAME>          # model and config are kept
aws sagemaker stop-notebook-instance --region <REGION> --notebook-instance-name <NAME>
aws sagemaker stop-training-job --region <REGION> --training-job-name <NAME>    # only if unexpected
# Consider Serverless Inference and notebook auto-stop lifecycle configs.`,
    run: sagemaker,
  },
  {
    id: "bedrock.provisioned_throughput",
    title: "Bedrock Provisioned Throughput",
    category: EXPENSIVE,
    severity: "HIGH",
    plain: "AI capacity set aside for you is charging by the hour, used or not.",
    why: `Provisioned Throughput often costs $20–$100+ an hour for each unit, whether or not you send any
requests. If you didn't commit to a term, it keeps charging until you delete it.`,
    fix: `aws bedrock list-provisioned-model-throughputs --region <REGION>
aws bedrock delete-provisioned-model-throughput --region <REGION> --provisioned-model-id <ARN_OR_NAME>
# Committed (1- or 6-month) purchases bill for the full term even if deleted.`,
    run: bedrockPt,
  },
  {
    id: "opensearch.domains",
    title: "OpenSearch domains",
    category: EXPENSIVE,
    severity: "INFO",
    plain: "Search clusters are running all day.",
    why: `OpenSearch charges for all the time a domain exists, plus storage. Ones made to try
something out are often forgotten.`,
    fix: `# If unused: take a manual snapshot, then
aws opensearch delete-domain --region <REGION> --domain-name <NAME>
# Otherwise right-size the instances, or consider OpenSearch Serverless for spiky workloads.`,
    run: opensearch,
  },
  {
    id: "rds.idle_instances",
    title: "Idle RDS instances",
    category: WASTE,
    severity: "MEDIUM",
    plain: "At least one database is running, but nothing has connected to it for a week.",
    why: `A database charges for all the time it's running, whether or not anything uses it. No connections for
7 days usually means it was forgotten. Keeping a standby copy (Multi-AZ) doubles the cost.`,
    fix: `# Snapshot and delete (best for forgotten instances):
aws rds delete-db-instance --region <REGION> --db-instance-identifier <ID> --final-db-snapshot-identifier <ID>-final
# Or stop it temporarily (RDS restarts stopped instances automatically after 7 days):
aws rds stop-db-instance --region <REGION> --db-instance-identifier <ID>`,
    run: rds,
  },
  {
    id: "vpc.nat_gateways",
    title: "Idle NAT gateways",
    category: WASTE,
    severity: "MEDIUM",
    plain: "At least one network gateway is costing money but carrying no traffic.",
    why: `A NAT gateway lets private servers reach the internet. Each one costs about $33 a month just for
having it ($0.045 an hour), plus $0.045 for each GB through it. They're easy to leave behind when a
test network is no longer used.`,
    fix: `aws ec2 delete-nat-gateway --region <REGION> --nat-gateway-id <NAT_ID>
aws ec2 release-address --region <REGION> --allocation-id <EIP_ALLOC_ID>   # its Elastic IP
# Cut data charges: add free gateway endpoints for S3/DynamoDB; use a NAT instance for dev VPCs.`,
    run: nat,
  },
  {
    id: "ebs.unattached_volumes",
    title: "Unattached EBS volumes",
    category: WASTE,
    severity: "LOW",
    plain: "You're paying for disks that aren't attached to any server.",
    why: `Deleting a server doesn't always delete its disk. The disk keeps charging for its full size (about
$0.08 per GB each month for gp3) until you delete it.`,
    fix: `aws ec2 create-snapshot --region <REGION> --volume-id <VOLUME_ID> --description "backup before delete"
aws ec2 delete-volume --region <REGION> --volume-id <VOLUME_ID>`,
    run: ebs,
  },
  {
    id: "ec2.idle_elastic_ips",
    title: "Unassociated Elastic IPs",
    category: WASTE,
    severity: "LOW",
    plain: "You're paying for internet addresses that nothing uses.",
    why: `Every public address costs $0.005 an hour, about $3.65 a month. One that isn't attached to anything
is pure waste.`,
    fix: `aws ec2 release-address --region <REGION> --allocation-id <ALLOCATION_ID>`,
    run: eips,
  },
  {
    id: "ebs.old_snapshots",
    title: "Old EBS snapshots",
    category: WASTE,
    severity: "LOW",
    plain: "Old disk backups are adding up.",
    why: `Snapshots are kept until someone deletes them. The real cost is probably lower than this estimate,
which counts each one at full size ($0.05 per GB each month). AWS stores only what changed since the
one before.`,
    fix: `aws ec2 describe-snapshots --region <REGION> --owner-ids self --query 'Snapshots[?StartTime<\`<YYYY-MM-DD>\`].[SnapshotId,VolumeSize,StartTime]' --output table
aws ec2 delete-snapshot --region <REGION> --snapshot-id <SNAPSHOT_ID>
# Automate with Amazon Data Lifecycle Manager, or move to the archive tier (~75% cheaper).`,
    run: snapshots,
  },
  {
    id: "quotas.gpu",
    title: "GPU instance quotas",
    category: BLAST,
    severity: "LOW",
    plain: "AWS would let someone with your keys start a lot of expensive servers.",
    why: `AWS limits how many GPU servers you can run. Yours is high. If a key leaks, that limit is the only
hard stop on how many an attacker can start.`,
    fix: `# Quotas can't be lowered via the API. Cap usage with an SCP or IAM policy instead, e.g. deny
# ec2:RunInstances when ec2:InstanceType matches p*/g*/trn*/inf* except for an allowlisted role.`,
    run: gpuQuotas,
  },
  {
    id: "regions.enabled_vs_used",
    title: "Enabled vs used regions",
    category: BLAST,
    severity: "LOW",
    plain: "Some regions are switched on, but you don't use them.",
    why: `Each region is a separate place where someone could spend your money while you aren't looking. You
can switch off the ones that were turned on by choice, and block the rest with a permission rule.`,
    fix: `aws account disable-region --region-name <OPT_IN_REGION>     # opt-in regions only
# Organizations: an SCP that denies everything outside your regions, e.g.
# {"Effect":"Deny","NotAction":["iam:*","sts:*","budgets:*","ce:*","organizations:*","support:*"],"Resource":"*",
#  "Condition":{"StringNotEquals":{"aws:RequestedRegion":["us-east-1","eu-west-1"]}}}`,
    run: regions,
  },
  {
    id: "account.spend_limits",
    title: "AWS spend limits eligibility",
    category: BLAST,
    severity: "INFO",
    plain: "AWS's hard spending limit may not be available to you.",
    why: `AWS spend limits (Sep 2026) can stop spending completely. They work only on accounts created with the
new sign-up experience on a Paid Plan, and go away once AWS Organizations is on, so most existing
accounts need the other alerts instead.`,
    fix: `# New-experience accounts without Organizations: Billing and Cost Management > Spend limits.
# Everyone else: Budgets + Cost Anomaly Detection + real-time alerts on expensive launches.`,
    run: spendLimits,
  },];
