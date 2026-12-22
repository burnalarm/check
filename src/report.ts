// Running the checks, scoring, and the report they produce.
import { DescribeRegionsCommand } from "@aws-sdk/client-ec2";
import { GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { readBill, type BillResult } from "./bill.ts";
import { CHECKS, SEVERITIES, type Check, type Severity, type Status } from "./checks.ts";
import { organization } from "./inventory.ts";
import { round } from "./prices.ts";
import { DEFAULT_REGIONS } from "./regions.ts";
import { isAccessDenied, mapLimit, ReadOnlyViolation, Scanner, shortError, SkipCheck, VERSION, type Options } from "./scanner.ts";

export interface Finding {
  id: string;
  title: string;
  category: string;
  severity: Severity;
  status: Status;
  summary: string;
  plain: string;
  why: string;
  fix: string;
  resources: string[];
  monthlyUsd?: number;
  lowerBound: boolean;
  notes: string[];
}

export interface Report {
  version: string;
  generatedAt: string;
  accountId: string;
  homeRegion: string;
  regions: string[];
  durationS: number;
  score: number;
  grade: Grade;
  risk: string;
  findings: Finding[];
  regionNotes: string[];
  bill?: BillResult; // undefined if it was switched off
}

// Each failing finding multiplies the score by (1 - weight). One HIGH costs 15 points, and
// stacked problems hurt without crashing straight to zero.
const SEVERITY_WEIGHT: Record<Severity, number> = { CRITICAL: 0.3, HIGH: 0.15, MEDIUM: 0.07, LOW: 0.03, INFO: 0 };
export const CRITICAL_SCORE_CAP = 64; // any CRITICAL finding caps the grade at D
export const GRADE_FLOORS = [["A", 90], ["B", 80], ["C", 70], ["D", 60], ["F", 0]] as const;
export type Grade = (typeof GRADE_FLOORS)[number][0];
export const GRADE_RISK: Record<Grade, string> = { A: "LOW", B: "MODERATE", C: "ELEVATED", D: "HIGH", F: "SEVERE" };
const severityRank = (s: Severity) => SEVERITIES.indexOf(s);

export function computeScore(findings: readonly Finding[]): number {
  let score = 100;
  let critical = false;
  for (const f of findings) {
    if (f.status !== "FAIL") continue;
    score *= 1 - (SEVERITY_WEIGHT[f.severity] ?? 0);
    critical ||= f.severity === "CRITICAL";
  }
  let result = round(score, 0);
  if (critical) result = Math.min(result, CRITICAL_SCORE_CAP);
  return Math.max(0, Math.min(100, result));
}

export const gradeFor = (score: number): Grade => GRADE_FLOORS.find(([, floor]) => score >= floor)![0];

/** A --fail-under value (a grade letter or a number) as a minimum score. Throws a message for bad values. */
export function parseThreshold(value: string): number {
  const v = value.trim().toUpperCase();
  const floor = GRADE_FLOORS.find(([grade]) => grade === v);
  if (floor) return floor[1];
  if (v === "E") return 60;
  if (!/^\d+$/.test(v)) throw new Error(`--fail-under expects a grade (A-F) or a score (0-100), got '${value}'`);
  const n = Number(v);
  if (n > 100) throw new Error("--fail-under score must be between 0 and 100");
  return n;
}

export const failing = (report: Report) => report.findings.filter((f) => f.status === "FAIL").sort((a, b) =>
  severityRank(a.severity) - severityRank(b.severity) || (b.monthlyUsd ?? 0) - (a.monthlyUsd ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

export const monthlyAtRisk = (report: Report) => round(failing(report).reduce((sum, f) => sum + (f.monthlyUsd ?? 0), 0), 2);

export const topFixes = (report: Report, n = 3) => failing(report).slice(0, n);

/** How many of AWS's own cost alerts are set up, out of those that apply to this account and could be checked. */
export function costAlerts(report: Report): { on: number; of: number; missing: string[] } | undefined {
  const names: Record<string, string> = { "budgets.none": "a budget", "ce.anomaly_detection": "alerts for unusual spending", "ai.cost_budgets": "a budget for AI" };
  const known = report.findings.filter((f) => f.id in names && (f.status === "PASS" || f.status === "FAIL"));
  if (!known.length) return undefined;
  const missing = known.filter((f) => f.status === "FAIL").map((f) => names[f.id]!);
  return { on: known.length - missing.length, of: known.length, missing };
}

export function counts(report: Report): Record<string, number> {
  const out: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of failing(report)) out[f.severity.toLowerCase()] = (out[f.severity.toLowerCase()] ?? 0) + 1;
  const withStatus = (status: Status) => report.findings.filter((f) => f.status === status).length;
  return { ...out, passed: withStatus("PASS"), info: withStatus("INFO"), skipped: withStatus("SKIPPED"), errors: withStatus("ERROR") };
}

export function selectChecks(only: readonly string[] | undefined, skip: readonly string[]): Check[] {
  const known = new Set(CHECKS.map((c) => c.id));
  for (const id of [...(only ?? []), ...skip]) {
    if (!known.has(id)) throw new Error(`Unknown check id '${id}'. Use --list-checks to see valid ids.`);
  }
  return CHECKS.filter((c) => (!only?.length || only.includes(c.id)) && !skip.includes(c.id));
}

/** Run one check. A check that breaks never sinks the scan: it becomes a skipped or errored finding. */
export async function runCheck(sc: Scanner, check: Check): Promise<Finding> {
  const base = { id: check.id, title: check.title, category: check.category, plain: check.plain, why: check.why, fix: check.fix, severity: check.severity, resources: [], lowerBound: false, notes: [] };
  try {
    const out = await check.run(sc);
    return {
      ...base, severity: out.severity ?? check.severity, status: out.status, summary: out.summary, resources: out.resources ?? [],
      monthlyUsd: out.monthlyUsd, lowerBound: out.lowerBound ?? false, notes: out.notes ?? [],
    };
  } catch (error) {
    if (error instanceof SkipCheck) return { ...base, status: "SKIPPED", summary: error.message };
    if (error instanceof ReadOnlyViolation) return { ...base, status: "ERROR", summary: error.message };
    if (isAccessDenied(error)) return { ...base, status: "SKIPPED", summary: `Access denied (${shortError(error)}). Attach iam-policy.json to scan this.` };
    return { ...base, status: "ERROR", summary: shortError(error) };
  }
}

async function resolveRegions(sc: Scanner, requested: string[] | undefined): Promise<void> {
  let enabled: string[] = [];
  try {
    const response = await sc.client("ec2").send(new DescribeRegionsCommand({
      AllRegions: true, Filters: [{ Name: "opt-in-status", Values: ["opt-in-not-required", "opted-in"] }],
    }));
    for (const r of response.Regions ?? []) {
      enabled.push(r.RegionName!);
      if (r.OptInStatus === "opted-in") sc.optedInRegions.push(r.RegionName!);
    }
  } catch (error) {
    if (error instanceof ReadOnlyViolation) throw error;
    enabled = [...DEFAULT_REGIONS];
    sc.regionNotes.push(`Couldn't list enabled regions (${shortError(error)}); scanning the ${enabled.length} default regions.`);
  }
  enabled = [...new Set(enabled)].sort();
  if (requested?.length) {
    const unknown = [...new Set(requested.filter((r) => !enabled.includes(r)))].sort();
    if (unknown.length) sc.regionNotes.push(`Skipping regions that aren't enabled: ${unknown.join(", ")}.`);
    const kept = requested.filter((r) => enabled.includes(r));
    sc.regions = kept.length ? kept : [...requested];
  } else {
    sc.regions = enabled;
  }
}

/** Scan the account. Throws only if the account can't be identified (no or bad credentials). */
export async function scan(options: Options): Promise<Report> {
  const started = performance.now();
  const checks = selectChecks(options.only, options.skip);
  const sc = new Scanner(options);
  try {
    sc.accountId = (await sc.client("sts").send(new GetCallerIdentityCommand({}))).Account ?? "";
    await resolveRegions(sc, options.regions);
    // Asking for certain checks means only those. A redacted report is for sharing, so it leaves out the amounts.
    const bill = !options.bill || options.only?.length ? undefined
      : options.redact ? Promise.resolve({ unavailable: "Left out because of --redact." })
      : readBill(sc, async () => (await organization(sc))?.MasterAccountId === sc.accountId);
    let done = 0;
    const findings = await mapLimit(checks, 8, async (check) => {
      const finding = await runCheck(sc, check);
      options.progress?.(++done, checks.length);
      return finding;
    });
    const score = computeScore(findings);
    const grade = gradeFor(score);
    return {
      version: VERSION, generatedAt: sc.now.toISOString().slice(0, 19) + "Z", accountId: sc.accountId, homeRegion: options.homeRegion,
      regions: [...sc.regions], durationS: round((performance.now() - started) / 1000, 1), score, grade, risk: GRADE_RISK[grade],
      findings, regionNotes: sc.regionNotes, bill: await bill,
    };
  } finally {
    sc.close();
  }
}
