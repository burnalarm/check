import assert from "node:assert/strict";
import { test } from "node:test";
import type { Severity, Status } from "../src/checks.ts";
import { computeScore, counts, CRITICAL_SCORE_CAP, failing, gradeFor, monthlyAtRisk, parseThreshold, topFixes, type Finding, type Report } from "../src/report.ts";

const finding = (severity: Severity, status: Status = "FAIL", monthlyUsd?: number): Finding => ({
  id: "x." + severity.toLowerCase(), title: "t", category: "c", severity, status, summary: "s", plain: "", why: "w", fix: "f", resources: [], monthlyUsd, lowerBound: false, notes: [],
});

test("a perfect score", () => {
  assert.equal(computeScore([]), 100);
  assert.equal(computeScore([finding("HIGH", "PASS"), finding("LOW", "SKIPPED")]), 100);
});

test("INFO findings don't count", () => assert.equal(computeScore([finding("INFO")]), 100));

for (const [severities, expected] of [
  [["HIGH"], 85], [["MEDIUM"], 93], [["LOW"], 97],
  [["HIGH", "HIGH"], 72], // 100 x .85 x .85 = 72.25
  [["HIGH", "MEDIUM", "LOW"], 77], // 100 x .85 x .93 x .97 = 76.68
] as [Severity[], number][]) {
  test(`scores multiply: ${severities.join("+")} = ${expected}`, () => assert.equal(computeScore(severities.map((s) => finding(s))), expected));
}

test("a critical finding caps the grade at D", () => {
  const score = computeScore([finding("CRITICAL")]);
  assert.equal(score, CRITICAL_SCORE_CAP);
  assert.equal(gradeFor(score), "D");
});

test("many failures bottom out at zero, never below", () => {
  const score = computeScore(Array.from({ length: 40 }, () => finding("CRITICAL")));
  assert.ok(score >= 0 && score <= 1);
});

test("grade boundaries", () => {
  for (const [score, grade] of [[100, "A"], [90, "A"], [89, "B"], [80, "B"], [79, "C"], [70, "C"], [69, "D"], [60, "D"], [59, "F"], [0, "F"]] as const) {
    assert.equal(gradeFor(score), grade, String(score));
  }
});

test("--fail-under values", () => {
  for (const [value, expected] of [["A", 90], ["b", 80], ["C", 70], ["D", 60], ["F", 0], ["75", 75], ["0", 0]] as const) assert.equal(parseThreshold(value), expected);
  for (const value of ["G", "101", "-1", "abc"]) assert.throws(() => parseThreshold(value), Error, value);
});

test("report ordering and totals", () => {
  const findings = [finding("LOW", "FAIL", 500), finding("HIGH", "FAIL", 10), finding("HIGH", "FAIL", 900), finding("MEDIUM")];
  findings[1]!.id = "a.high";
  findings[2]!.id = "b.high";
  const report: Report = { version: "t", generatedAt: "now", accountId: "123456789012", homeRegion: "us-east-1", regions: ["us-east-1"],
    durationS: 1, score: 50, grade: "F", risk: "SEVERE", findings, regionNotes: [] };
  assert.deepEqual(failing(report).map((f) => f.id), ["b.high", "a.high", "x.medium", "x.low"]);
  assert.equal(monthlyAtRisk(report), 1410);
  assert.deepEqual(topFixes(report).map((f) => f.id), ["b.high", "a.high", "x.medium"]);
  const c = counts(report);
  assert.deepEqual([c.high, c.medium, c.low, c.critical], [2, 1, 1, 0]);
});
