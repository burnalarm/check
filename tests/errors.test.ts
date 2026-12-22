// Denied access, opt-in or unavailable regions and unexpected errors must never sink a scan.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { CHECKS } from "../src/checks.ts";
import { DEFAULT_REGIONS } from "../src/regions.ts";
import { isRegionUnavailable } from "../src/scanner.ts";
import { awsError, denied, healthyWorld, noEndpoint, type World } from "./fakes.ts";
import { runAll, runCheck } from "./helpers.ts";

let healthy: World;
beforeEach(() => { healthy = healthyWorld(); });

test("a global check with access denied is skipped", async () => {
  healthy.deny("budgets:DescribeBudgets");
  const f = await runCheck(healthy, "budgets.none");
  assert.equal(f.status, "SKIPPED");
  assert.ok(f.summary.includes("AccessDenied") && f.summary.includes("iam-policy.json"));
});

test("a new account without Cost Explorer is told to open it, not to change its IAM policy", async () => {
  healthy.on("ce:GetAnomalyMonitors", awsError("AccessDeniedException", "User not enabled for cost explorer access"));
  const f = await runCheck(healthy, "ce.anomaly_detection");
  assert.equal(f.status, "SKIPPED");
  assert.ok(f.summary.includes("Open it once") && !f.summary.includes("iam-policy.json"));
});

test("IAM denied skips the IAM checks only, and skipped checks don't hurt the score", async () => {
  healthy.deny("iam:ListUsers").deny("iam:GetAccountSummary");
  const report = await runAll(healthy);
  const byId = Object.fromEntries(report.findings.map((f) => [f.id, f]));
  for (const id of ["iam.old_access_keys", "iam.admin_keys", "iam.unused_keys", "root.access_keys", "root.mfa"]) assert.equal(byId[id]!.status, "SKIPPED", id);
  assert.equal(byId["budgets.none"]!.status, "PASS");
  assert.equal(report.grade, "A");
});

test("access denied in some regions adds a note", async () => {
  healthy.perRegion("ec2:DescribeVolumes", { "eu-west-1": denied(), "us-east-1": { Volumes: [{ VolumeId: "vol-1", Size: 10, VolumeType: "gp3" }] } });
  const f = await runCheck(healthy, "ebs.unattached_volumes");
  assert.equal(f.status, "FAIL");
  assert.ok(f.notes.some((n) => n.includes("Access denied in 1 region(s): eu-west-1")));
});

test("access denied in every region is skipped", async () => {
  healthy.deny("ec2:DescribeAddresses");
  const f = await runCheck(healthy, "ec2.idle_elastic_ips");
  assert.ok(f.status === "SKIPPED" && f.summary.includes("all 4 scanned regions"));
});

test("an opt-in or unavailable region is quietly left out", async () => {
  healthy.perRegion("guardduty:ListDetectors", { "ap-southeast-3": awsError("UnrecognizedClientException") }, { DetectorIds: ["d"] });
  const f = await runCheck(healthy, "guardduty.enabled");
  assert.ok(f.status === "PASS" && f.summary.includes("3 scanned regions") && f.notes.length === 0);
});

test("a region where the service has no address counts as unavailable", async () => {
  healthy.perRegion("sagemaker:ListEndpoints", { "ap-southeast-3": noEndpoint("api.sagemaker.ap-southeast-3.amazonaws.com") });
  assert.equal((await runCheck(healthy, "sagemaker.running")).status, "PASS");
});

test("an unexpected error in every region is an error, not a crash", async () => {
  healthy.on("ec2:DescribeSnapshots", awsError("InternalError"));
  const f = await runCheck(healthy, "ebs.old_snapshots");
  assert.ok(f.status === "ERROR" && f.summary.includes("InternalError"));
});

test("an unexpected error in one region is noted", async () => {
  healthy.perRegion("ec2:DescribeSnapshots", { "eu-west-1": awsError("RequestLimitExceeded") });
  const f = await runCheck(healthy, "ebs.old_snapshots");
  assert.equal(f.status, "PASS");
  assert.ok(f.notes.some((n) => n.includes("RequestLimitExceeded on DescribeSnapshots")));
});

test("a bug inside a check becomes an error finding", async (t) => {
  const check = CHECKS.find((c) => c.id === "root.mfa")!;
  t.mock.method(check, "run", async () => { throw new TypeError("kaboom"); });
  const f = await runCheck(healthy, "root.mfa");
  assert.ok(f.status === "ERROR" && f.summary.includes("kaboom"));
});

test("if regions can't be listed, the default regions are scanned", async () => {
  healthy.deny("ec2:DescribeRegions");
  const report = await runAll(healthy, { only: ["root.mfa"] });
  assert.deepEqual(report.regions, [...DEFAULT_REGIONS].sort());
  assert.ok(report.regionNotes[0]!.includes("Couldn't list enabled regions"));
});

test("a requested region that isn't enabled is noted", async () => {
  const report = await runAll(healthy, { only: ["root.mfa"], regions: ["us-east-1", "me-south-1"] });
  assert.deepEqual(report.regions, ["us-east-1"]);
  assert.ok(report.regionNotes[0]!.includes("me-south-1"));
});

test("shared inventory is fetched once per region", async () => {
  await runAll(healthy);
  assert.equal(healthy.calls.filter((c) => c.operation === "DescribeInstances").length, 4); // shared by 3 checks
  assert.equal(healthy.calls.filter((c) => c.operation === "DescribeBudgets").length, 1); // shared by 2 checks
});

test("programming errors aren't mistaken for unavailable regions", () => {
  assert.ok(!isRegionUnavailable(new TypeError("Cannot read properties of undefined")));
  assert.ok(!isRegionUnavailable(Object.assign(new Error("bad"), { code: "ERR_INVALID_ARG_TYPE" })));
  assert.ok(isRegionUnavailable(noEndpoint()));
  assert.ok(isRegionUnavailable(awsError("OptInRequired")));
  assert.ok(!isRegionUnavailable(awsError("ThrottlingException")));
});
