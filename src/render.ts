// The three report formats: text for the terminal, Markdown for GitHub, and JSON for CI.
import type { Severity } from "./checks.ts";
import { maskAccount, number, usd, wrap } from "./format.ts";
import { PRICES_AS_OF, round } from "./prices.ts";
import { counts, failing, monthlyAtRisk, topFixes, type Finding, type Report } from "./report.ts";

export const TOOL_NAME = "BurnAlarm Check";
export const REPO_URL = "https://github.com/burnalarm/check";
export const CTA_URL = "https://burnalarm.com/?s=scanner";
export const CTA_TEXT = "This was a one-time check. Hosted alerts for new expensive resources are in development: https://burnalarm.com/?s=scanner";

const CODES: Record<string, string> = {
  bold: "1", dim: "2", red: "31", green: "32", yellow: "33", blue: "34", cyan: "36", bred: "1;31", bgred: "1;37;41",
};
const SEVERITY_STYLE: Record<Severity, string> = { CRITICAL: "bgred", HIGH: "bred", MEDIUM: "yellow", LOW: "cyan", INFO: "dim" };
const GRADE_STYLE: Record<string, string> = { A: "green", B: "green", C: "yellow", D: "bred", F: "bgred" };
const ANSI = /\x1b\[[0-9;]*m/g;

export const visibleLength = (text: string) => [...text.replace(ANSI, "")].length;

export function colorEnabled(mode: string, isTTY: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (mode === "always") return true;
  if (mode === "never") return false;
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR) return true;
  if (env.TERM === "dumb") return false;
  return isTTY;
}

function countsLine(report: Report): string {
  const c = counts(report);
  const parts = (["critical", "high", "medium", "low"] as const).map((s) => `${c[s]} ${s}`);
  const tail = [`${c.passed} passed`];
  if (c.skipped) tail.push(`${c.skipped} skipped`);
  if (c.errors) tail.push(`${c.errors} errors`);
  return [...parts, ...tail].join(" · ");
}

function moneyLine(report: Report): string {
  const total = monthlyAtRisk(report);
  const lower = failing(report).some((f) => f.lowerBound && f.monthlyUsd);
  if (total < 1) return "No measurable monthly spend on flagged resources";
  return `${usd(total, lower)}/mo running on flagged resources (estimate)`;
}

const accountLabel = (report: Report, showAccountId: boolean) => (showAccountId ? report.accountId : maskAccount(report.accountId));
const indent = (text: string, prefix: string) => text.split("\n").map((line) => (line ? prefix + line : line)).join("\n");
const byStatus = (report: Report, ...statuses: string[]) => report.findings.filter((f) => statuses.includes(f.status));
const flatten = (text: string) => text.split(/\s+/).filter(Boolean).join(" ");

export interface TextOptions { color?: boolean; cta?: boolean; showAccountId?: boolean; maxResources?: number }

export function renderText(report: Report, { color = false, cta = true, showAccountId = false, maxResources = 10 }: TextOptions = {}): string {
  const s = (text: string, ...styles: string[]) =>
    color && styles.length ? `\x1b[${styles.map((x) => CODES[x]).filter(Boolean).join(";")}m${text}\x1b[0m` : text;
  const out: string[] = [];
  out.push(s(`${TOOL_NAME} v${report.version}`, "bold") + s(" · read-only AWS bill-shock risk scan", "dim"));
  out.push(s(`Account ${accountLabel(report, showAccountId)} · ${report.regions.length} regions · ${report.findings.length} checks · ${number(report.durationS, 1)}s · ${report.generatedAt}`, "dim"));
  out.push("");

  const gradeStyle = GRADE_STYLE[report.grade] ?? "bold";
  const lines = [
    `${s("SCORE", "dim")}  ${s(String(report.score), "bold")}/100    ${s("GRADE", "dim")}  ${s(` ${report.grade} `, gradeStyle)}    ${s("RISK", "dim")}  ${s(report.risk, "DF".includes(report.grade) ? gradeStyle : "bold")}`,
    countsLine(report),
    moneyLine(report),
  ];
  const width = Math.max(...lines.map(visibleLength)) + 4;
  out.push("╭" + "─".repeat(width) + "╮");
  for (const line of lines) out.push(`│  ${line}${" ".repeat(width - 2 - visibleLength(line))}│`);
  out.push("╰" + "─".repeat(width) + "╯");
  out.push("");

  const fails = failing(report);
  const notes = byStatus(report, "INFO");
  if (fails.length) {
    out.push(s("FINDINGS", "bold"));
    for (const f of fails) {
      const money = f.monthlyUsd ? "  " + s(usd(f.monthlyUsd, f.lowerBound) + "/mo", "bold") : "";
      out.push(`${s(` ${f.severity.padEnd(8)} `, SEVERITY_STYLE[f.severity])} ${s(f.title, "bold")}${money}`);
      out.push(`           ${f.summary}`);
      for (const r of f.resources.slice(0, maxResources)) out.push(`           ${s("•", "dim")} ${r}`);
      if (f.resources.length > maxResources) out.push(s(`           … and ${f.resources.length - maxResources} more (use --format json for all)`, "dim"));
      for (const n of f.notes) out.push(s("           note: " + n, "dim"));
      out.push(s(wrap(flatten(f.why), 100, " ".repeat(11) + "why: ", " ".repeat(16)), "dim"));
      out.push(s(`           id:  ${f.id}`, "dim"));
      out.push("");
    }
  }
  if (notes.length) {
    out.push(s("WORTH A LOOK", "bold"));
    for (const f of notes) {
      const money = f.monthlyUsd ? "  " + usd(f.monthlyUsd) + "/mo" : "";
      out.push(` ${s("i", "blue")} ${s(f.title, "bold")}${money}`);
      out.push(`   ${f.summary}`);
      for (const r of f.resources.slice(0, maxResources)) out.push(`   ${s("•", "dim")} ${r}`);
      for (const n of f.notes) out.push(s("   note: " + n, "dim"));
    }
    out.push("");
  }
  const passed = byStatus(report, "PASS");
  if (passed.length) {
    out.push(s(`PASSED (${passed.length})`, "bold"));
    for (const f of passed) out.push(` ${s("✓", "green")} ${f.title}`);
    out.push("");
  }
  const skipped = byStatus(report, "SKIPPED", "ERROR");
  if (skipped.length) {
    out.push(s(`SKIPPED / ERRORS (${skipped.length})`, "bold"));
    for (const f of skipped) out.push(` ${f.status === "SKIPPED" ? "–" : s("✗", "red")} ${f.title}: ${s(f.summary, "dim")}`);
    out.push("");
  }
  if (report.regionNotes.length) {
    for (const n of report.regionNotes) out.push(s("note: " + n, "dim"));
    out.push("");
  }

  const top = topFixes(report);
  if (top.length) {
    out.push(s(top.length === 1 ? "TOP FIX" : `TOP ${top.length} FIXES`, "bold"));
    top.forEach((f, i) => {
      out.push(` ${i + 1}. ${s(f.title, "bold")}  ${s(`[${f.severity}]`, "dim")}`);
      out.push(s(indent(f.fix, "    "), "cyan"));
      out.push("");
    });
  } else {
    out.push(s("Nice: no failing checks. Keep it that way with real-time alerts.", "green"));
    out.push("");
  }
  out.push(s(`Prices are approximate us-east-1 on-demand list prices (${PRICES_AS_OF}). Read-only scan; nothing was changed.`, "dim"));
  if (cta) {
    out.push(s("───", "dim"));
    out.push(s(CTA_TEXT, "bold"));
  }
  return out.join("\n") + "\n";
}

const MD_SEVERITY: Record<Severity, string> = { CRITICAL: "🔴 CRITICAL", HIGH: "🟠 HIGH", MEDIUM: "🟡 MEDIUM", LOW: "🔵 LOW", INFO: "⚪ INFO" };
const mdEscape = (text: string) => text.replaceAll("|", "\\|");

export interface MarkdownOptions { cta?: boolean; showAccountId?: boolean; maxResources?: number }

export function renderMarkdown(report: Report, { cta = true, showAccountId = false, maxResources = 25 }: MarkdownOptions = {}): string {
  const out: string[] = [];
  out.push(`## ${TOOL_NAME} report: grade **${report.grade}** (${report.score}/100)`, "");
  out.push(`**Risk:** ${report.risk} · **Account:** \`${accountLabel(report, showAccountId)}\` · **Regions scanned:** ${report.regions.length} · `
    + `**Checks:** ${report.findings.length} · **Duration:** ${number(report.durationS)}s · **Version:** ${report.version} · **Date:** ${report.generatedAt}`, "");
  out.push(`> ${countsLine(report)} · ${moneyLine(report)}`, "");
  const fails = failing(report);
  if (fails.length) {
    out.push("| Severity | Finding | Est. $/mo | Check ID |", "|---|---|---:|---|");
    for (const f of fails) {
      out.push(`| ${MD_SEVERITY[f.severity]} | ${mdEscape(f.title + ": " + f.summary)} | ${f.monthlyUsd ? usd(f.monthlyUsd, f.lowerBound) : ""} | \`${f.id}\` |`);
    }
    out.push("", "### Top fixes", "");
    topFixes(report).forEach((f, i) => {
      out.push(`${i + 1}. **${f.title}** (${f.severity})`, "", "   ```bash", indent(f.fix, "   "), "   ```", "");
    });
    out.push("<details><summary>Finding details</summary>", "");
    for (const f of fails) {
      out.push(`#### ${MD_SEVERITY[f.severity]} ${f.title}`, "", f.summary, "", "_Why it matters:_ " + flatten(f.why), "");
      for (const r of f.resources.slice(0, maxResources)) out.push(`- \`${r}\``);
      if (f.resources.length > maxResources) out.push(`- … and ${f.resources.length - maxResources} more`);
      for (const n of f.notes) out.push(`- _Note: ${n}_`);
      out.push("", "```bash", f.fix, "```", "");
    }
    out.push("</details>", "");
  } else {
    out.push("No failing checks. 🎉", "");
  }
  const notes = byStatus(report, "INFO"), passed = byStatus(report, "PASS"), skipped = byStatus(report, "SKIPPED", "ERROR");
  out.push(`<details><summary>Worth a look (${notes.length}) · Passed (${passed.length}) · Skipped (${skipped.length})</summary>`, "");
  for (const f of notes) out.push(`- ℹ️ **${f.title}**${f.monthlyUsd ? ` (${usd(f.monthlyUsd)}/mo)` : ""}: ${f.summary}`);
  for (const f of passed) out.push(`- ✅ ${f.title}`);
  for (const f of skipped) out.push(`- ⏭️ ${f.title}: ${f.summary} (${f.status.toLowerCase()})`);
  out.push("", "</details>", "");
  out.push(`<sub>Read-only scan. Prices are approximate us-east-1 on-demand list prices (${PRICES_AS_OF}).</sub>`, "");
  let footer = `_Generated by [${TOOL_NAME}](${REPO_URL}) v${report.version}._`;
  if (cta) footer += " " + CTA_TEXT.replace(CTA_URL, `[${CTA_URL.replace("https://", "")}](${CTA_URL})`);
  out.push(footer);
  return out.join("\n") + "\n";
}

const findingJson = (f: Finding) => ({
  id: f.id, title: f.title, category: f.category, severity: f.severity, status: f.status, summary: f.summary, why: f.why, fix: f.fix,
  resources: [...f.resources], est_monthly_usd: f.monthlyUsd === undefined ? null : round(f.monthlyUsd, 2),
  estimate_is_lower_bound: f.lowerBound, notes: [...f.notes],
});

export function renderJson(report: Report, showAccountId = false): string {
  return JSON.stringify({
    schema_version: 1,
    tool: "burnalarm-check",
    version: report.version,
    generated_at: report.generatedAt,
    account_id: accountLabel(report, showAccountId),
    home_region: report.homeRegion,
    regions_scanned: report.regions,
    duration_s: report.durationS,
    score: report.score,
    grade: report.grade,
    risk: report.risk,
    est_monthly_usd_flagged: monthlyAtRisk(report),
    prices_as_of: PRICES_AS_OF,
    counts: counts(report),
    top_fixes: topFixes(report).map((f) => f.id),
    findings: report.findings.map(findingJson),
    notes: report.regionNotes,
  }, null, 2) + "\n";
}
