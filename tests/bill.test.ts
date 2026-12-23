// The plain-English bill: which days it reads, what it says, and what happens when it can't be read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBill, buildCredits, describeBill, KINDS, money, periods, type Cost } from "../src/bill.ts";
import { CHECKS } from "../src/checks.ts";
import { renderJson, renderMarkdown, renderText } from "../src/render.ts";
import { costAlerts, type Report } from "../src/report.ts";
import { ACCOUNT_ID, awsError, bill, demoWorld, denied, healthyWorld, type BillRows, type World } from "./fakes.ts";
import { runAll } from "./helpers.ts";

const COMPUTE = "Amazon Elastic Compute Cloud - Compute", RDS = "Amazon Relational Database Service";
const DECEMBER = periods(new Date("2026-12-20T12:00:00Z"));
const cost = (service: string, usage: string, amount: number): Cost => ({ service, usage, amount });
const describe = (now: Cost[], before: Cost[], findings?: Parameters<typeof describeBill>[1]) => describeBill(buildBill(now, before, DECEMBER), findings);
const lookups = (world: World) => world.calls.filter((c) => c.operation === "GetCostAndUsage");
const unavailable = (report: Report) => (report.bill && "unavailable" in report.bill ? report.bill.unavailable : undefined);

test("days: this month so far against the same days last month", () => {
  assert.deepEqual(DECEMBER, { fullMonth: false, current: { Start: "2026-12-01", End: "2026-12-19" }, previous: { Start: "2026-11-01", End: "2026-11-19" } });
});

test("days: early in a month, the last two full months, across a new year", () => {
  assert.deepEqual(periods(new Date("2027-01-01T00:00:00Z")), { fullMonth: true, current: { Start: "2026-12-01", End: "2027-01-01" }, previous: { Start: "2026-11-01", End: "2026-12-01" } });
  assert.equal(periods(new Date("2027-01-04T23:59:59Z")).fullMonth, true);
  assert.deepEqual(periods(new Date("2027-01-05T00:00:00Z")), { fullMonth: false, current: { Start: "2027-01-01", End: "2027-01-04" }, previous: { Start: "2026-12-01", End: "2026-12-04" } });
});

test("days: never past the end of a shorter month", () => {
  assert.deepEqual(periods(new Date("2027-03-31T12:00:00Z")).previous, { Start: "2027-02-01", End: "2027-03-01" });
});

test("amounts read the way people write them", () => {
  assert.deepEqual([0, 0.004, 0.5, 9.99, 9.999, 1417.6, -12.4, -0.001].map((n) => money(n)), ["$0", "$0.00", "$0.50", "$9.99", "$10", "$1,418", "-$12", "$0.00"]);
  assert.equal(money(12, "CNY"), "CNY 12");
});

test("each AWS charge gets the right explanation", () => {
  const cases: [string, string, string][] = [
    [COMPUTE, "BoxUsage:t3.micro", "servers"], [COMPUTE, "EUW1-SpotUsage:m5.large", "servers"], [COMPUTE, "DataTransfer-Out-Bytes", "transfer-out"],
    ["EC2 - Other", "EBS:VolumeUsage.gp3", "disks"], ["EC2 - Other", "USW2-EBS:VolumeP-IOPS.io2", "disks"], ["EC2 - Other", "EBS:SnapshotUsage", "snapshots"],
    ["EC2 - Other", "USE2-NatGateway-Bytes", "nat"], ["EC2 - Other", "CPUCredits:t3", "cpu-credits"], ["EC2 - Other", "DataTransfer-Regional-Bytes", "transfer-zones"],
    ["EC2 - Other", "USE1-USW2-AWS-Out-Bytes", "transfer-regions"], ["Amazon Virtual Private Cloud", "PublicIPv4:InUseAddress", "public-ip"],
    ["Amazon Virtual Private Cloud", "VpcEndpoint-Hours", "vpc-endpoint"], ["Amazon Elastic Load Balancing", "LoadBalancerUsage", "load-balancer"],
    [RDS, "InstanceUsage:db.t3.micro", "databases"], [RDS, "ExtendedSupport:Yr1-Yr2:PostgreSQL11", "extended-support"],
    [RDS, "RDS:ChargedBackupUsage", "database-backups"], [RDS, "USE2-Aurora:BackupUsage", "database-backups"], [RDS, "RDS:GP3-Storage", "databases"], ["Amazon Neptune", "BackupUsage", "database-backups"],
    ["Amazon Elastic Container Service for Kubernetes", "AmazonEKS-Hours:perCluster", "eks"], ["Amazon Elastic Kubernetes Service", "AmazonEKS-Hours:extendedSupport", "extended-support"],
    ["Amazon Elastic Container Service", "Fargate-vCPU-Hours:perCPU", "fargate"], ["Amazon EC2 Container Registry (ECR)", "TimedStorage-ByteHrs", "ecr"],
    ["Claude Sonnet 5 (Amazon Bedrock Edition)", "USE1-MP:USE1_OutputTokenCount-Units", "bedrock"], ["AmazonCloudWatch", "CW:AlarmMonitorUsage", "cloudwatch"],
    ["CloudWatch Events", "Event-64K-Chunks", "messages"], ["Amazon CloudFront", "US-DataTransfer-Out-Bytes", "cloudfront"], ["Amazon Lightsail", "BundleUsage:0.5GB", "lightsail"],
    ["Amazon Registrar", "domain", "domains"], ["Savings Plans for AWS Compute usage", "ComputeSP:1yrNoUpfront", "savings-plans"], ["AWS Support (Business)", "Dollar", "support"],
  ];
  for (const [service, usage, id] of cases) assert.equal(buildBill([cost(service, usage, 5)], [], DECEMBER).lines[0]!.id, id, `${service} ${usage}`);
});

test("backups left behind by a deleted database aren't described as a running database", () => {
  const { rows } = describe([cost(RDS, "RDS:ChargedBackupUsage", 19)], [cost(RDS, "RDS:ChargedBackupUsage", 19)]);
  assert.equal(rows[0]!.name, "Database backups");
  assert.match(rows[0]!.text, /until you delete them, even if the database is gone/);
  assert.doesNotMatch(rows[0]!.text, /run all day/);
});

test("explanations have unique ids and point to real checks", () => {
  assert.equal(new Set(KINDS.map((k) => k.id)).size, KINDS.length);
  for (const k of KINDS) {
    assert.ok(k.service || k.usage, k.id);
    if (k.check) assert.ok(CHECKS.some((c) => c.id === k.check), k.id);
  }
});

test("a new charge is called new, and named as what changed", () => {
  const t = describe([cost(RDS, "InstanceUsage:db.t3.medium", 67), cost("EC2 - Other", "NatGateway-Hours", 28), cost("EC2 - Other", "NatGateway-Bytes", 1)], [cost(RDS, "InstanceUsage:db.t3.medium", 67)]);
  assert.equal(t.headline, "December 1–18: $96. That's $29 more than the same days last month.");
  assert.ok(t.rows[1]!.text.startsWith("NEW this month."));
  assert.equal(t.changed, "almost all of the increase is Network gateways (NAT gateways) (AWS calls it \"NatGateway-Hours\"), up $29.");
  assert.ok(t.look!.includes("do you recognize this new charge?"));
});

test("a charge that went away explains a drop", () => {
  const t = describe([cost(RDS, "InstanceUsage:db.t3.medium", 67)], [cost(RDS, "InstanceUsage:db.t3.medium", 67), cost(COMPUTE, "BoxUsage:m5.large", 40)]);
  assert.ok(t.headline.includes("$40 less than"));
  assert.ok(t.changed!.includes("drop is Servers (EC2)") && t.changed!.includes("down $40"));
  assert.equal(t.rows.length, 1);
});

test("offsetting changes aren't hidden by a steady total", () => {
  const t = describe([cost(RDS, "InstanceUsage:x", 90), cost(COMPUTE, "BoxUsage:x", 50)], [cost(RDS, "InstanceUsage:x", 50), cost(COMPUTE, "BoxUsage:x", 90)]);
  assert.ok(t.headline.includes("about the same as"));
  assert.equal(t.changed, 'the total barely moved, but Databases (RDS) (AWS calls it "InstanceUsage:x") went up $40, and Servers (EC2) (AWS calls it "BoxUsage:x") went down $40.');
});

test("one charge that rose more than the total did", () => {
  const t = describe([cost(RDS, "InstanceUsage:x", 150), cost(COMPUTE, "BoxUsage:x", 50)], [cost(RDS, "InstanceUsage:x", 50), cost(COMPUTE, "BoxUsage:x", 90)]);
  assert.equal(t.changed, 'Databases (RDS) (AWS calls it "InstanceUsage:x") went up $100. Everything else went down $40 overall.');
});

test("two charges that rose are both named when others fell", () => {
  const t = describe(
    [cost("AmazonCloudWatch", "a", 1009), cost(RDS, "Multi-AZUsage:x", 624), cost("AWS Lambda", "b", 131), cost("Amazon Neptune", "InstanceUsage:db.r5.large", 260), cost("Other", "c", 646)],
    [cost("AmazonCloudWatch", "a", 815), cost(RDS, "Multi-AZUsage:x", 366), cost("AWS Lambda", "b", 172), cost("Amazon Neptune", "InstanceUsage:db.r5.large", 260), cost("Other", "c", 870)]);
  assert.equal(t.changed, 'Databases (RDS) (AWS calls it "Multi-AZUsage:x") went up $258, and Logs and monitoring (CloudWatch) (AWS calls it "a") went up $194. Everything else went down $265 overall.');
  assert.ok(t.rows.some((r) => r.name === "Graph databases (Neptune)" && r.text.includes("Nearly all of this is for keeping them running")));
});

test("two charges behind the same increase are both named", () => {
  const t = describe([cost(RDS, "x", 160), cost("AmazonCloudWatch", "y", 90)], [cost(RDS, "x", 100), cost("AmazonCloudWatch", "y", 50)]);
  assert.equal(t.changed, 'most of the increase is Databases (RDS) (AWS calls it "x"), up $60. Next is Logs and monitoring (CloudWatch) (AWS calls it "y"), up $40.');
});

test("credits are shown, with what's left to pay", () => {
  const credits = (rows: Cost[], total = 2670) => describeBill(buildBill([cost("AmazonCloudWatch", "x", total)], [], DECEMBER, "USD", false, buildCredits(rows)));
  const t = credits([cost("Credit", "AmazonCloudWatch", -39.84)]);
  assert.equal(t.credits, "AWS then took $40 off in credits, nearly all for Logs and monitoring (CloudWatch). So for these days you'd pay about $2,630, before tax.");
  assert.ok(t.notes[0]!.startsWith("Amounts are before tax and credits."));
  assert.equal(credits([cost("Credit", "A", -20), cost("Refund", "B", -20)]).credits, "AWS then took $40 off in credits and refunds. So for these days you'd pay about $2,630, before tax.");
  assert.ok(credits([cost("Credit", "A", -50)], 50).credits!.includes("you'd pay nothing"));
  const none = credits([]);
  assert.equal(none.credits, undefined);
  assert.ok(none.notes[0]!.includes("There were no credits or refunds"));
});

test("without the credits lookup, the bill still shows and says so", async () => {
  const rows = bill([[RDS, "InstanceUsage:x", 10, 10]]);
  const report = await runAll(healthyWorld().on("ce:GetCostAndUsage", (r: string, p: any) => { if (p.Filter.Dimensions) throw awsError("InternalError"); return rows(r, p); }));
  assert.ok(renderText(report).replace(/\s+/g, " ").includes("We couldn't check for credits"));
  assert.equal(JSON.parse(renderJson(report)).bill.credits, null);
});

test("amounts are rounded once", () => {
  assert.equal(describe([cost("AWS Key Management Service", "x", 121.4998)], []).rows[0]!.amount, "$121");
});

test("an unknown charge is shown by AWS's name, and counted as unexplained", () => {
  const t = describe([cost(RDS, "InstanceUsage:x", 94), cost("AWS Ground Station", "USE1-XYZ", 6)], []);
  assert.ok(t.coverage.includes("94%") && t.coverage.includes("AWS Ground Station"));
  assert.ok(t.rows[1]!.text.includes('AWS calls the main charge "USE1-XYZ"'));
});

test("small charges share a line, and the lines add up to the total", () => {
  const now = KINDS.filter((k) => k.service && !k.usage).slice(0, 12).map((_, i) => cost(`Service ${i}`, "x", i < 4 ? 100 : 1));
  const b = buildBill(now, [], DECEMBER);
  const t = describeBill(b);
  assert.deepEqual([t.rows.length, t.rows.at(-1)], [5, { amount: "$8.00", name: "Everything else", text: "8 smaller charges." }]);
  assert.equal(b.total, 408);
});

test("no charges at all", () => {
  const t = describe([], []);
  assert.equal(t.headline, "December 1–18: $0. There were no charges in the same days last month.");
  assert.deepEqual([t.rows, t.changed, t.look, t.coverage], [[], undefined, undefined, ""]);
});

test("early in a month it says it compares full months", async () => {
  const world = healthyWorld().on("ce:GetCostAndUsage", bill([[RDS, "InstanceUsage:x", 100, 50]], "2026-12-01"));
  const text = renderText(await runAll(world, { now: new Date("2027-01-02T12:00:00Z") }));
  assert.ok(text.includes("December: $100. That's $50 more than November."));
});

test("the demo bill comes first in the text and Markdown reports, and points to a finding", async () => {
  const report = await runAll(demoWorld());
  const text = renderText(report), md = renderMarkdown(report);
  assert.ok(text.indexOf("YOUR BILL, IN PLAIN ENGLISH") < text.indexOf("SCORE"));
  assert.ok(md.indexOf("### Your bill, in plain English") < md.indexOf("### What could make it jump"));
  for (const out of [text.replace(/\s+/g, " "), md]) assert.ok(out.includes("one very expensive server is running. Details are in the findings below.") && out.includes("BoxUsage:g5.12xlarge"));
  const data = JSON.parse(renderJson(report));
  assert.deepEqual([data.bill.available, data.bill.start, data.bill.end, data.bill.currency, data.bill.lines[0].id, data.bill.credits], [true, "2026-12-01", "2026-12-18", "USD", "servers", -38.61]);
  assert.deepEqual(data.cost_alerts, { on: 2, of: 3, missing: ["a budget for AI"] });
});

test("the bill doesn't change the score", async () => {
  assert.equal((await runAll(demoWorld())).score, (await runAll(demoWorld(), { bill: false })).score);
});

test("a scan makes three bill lookups: two without tax, credits or refunds, and one for credits", async () => {
  const world = demoWorld();
  await runAll(world);
  const filters = lookups(world).map((c) => c.params.Filter);
  assert.deepEqual(filters.filter((f) => f.Not).map((f) => f.Not.Dimensions), Array(2).fill({ Key: "RECORD_TYPE", Values: ["Credit", "Refund", "Tax"] }));
  assert.deepEqual(filters.filter((f) => !f.Not), [{ Dimensions: { Key: "RECORD_TYPE", Values: ["Credit", "Refund"] } }]);
});

test("no bill lookups with --no-bill, chosen checks or --redact", async () => {
  for (const options of [{ bill: false }, { only: ["root.mfa"] }, { redact: true }]) {
    const world = demoWorld();
    const report = await runAll(world, options);
    assert.equal(lookups(world).length, 0);
    assert.ok(!renderText(report).includes("$1,474"));
  }
  assert.ok(!renderText(await runAll(demoWorld(), { bill: false })).includes("PLAIN ENGLISH"));
  assert.ok(renderText(await runAll(demoWorld(), { redact: true })).includes("Left out because of --redact"));
});

test("a bill on several pages is added up, but never past five pages", async () => {
  const page = (rows: BillRows, token?: string) => ({ ...bill(rows)("", { TimePeriod: { Start: "2026-12-01" } }), NextPageToken: token });
  let world = healthyWorld().on("ce:GetCostAndUsage", (_: string, p: { NextPageToken?: string }) => (p.NextPageToken ? page([[RDS, "InstanceUsage:x", 2, 2]]) : page([[RDS, "InstanceUsage:x", 1, 1]], "more")));
  const report = await runAll(world);
  assert.ok(report.bill && "bill" in report.bill && report.bill.bill.total === 3);
  world = healthyWorld().on("ce:GetCostAndUsage", () => page([[RDS, "InstanceUsage:x", 1, 1]], "more"));
  assert.ok(unavailable(await runAll(world))!.includes("too many different charges"));
  assert.equal(lookups(world).length, 11);
});

test("a bill that can't be read says why, and the scan carries on", async () => {
  const cases: [Error, string][] = [
    [denied(), "ce:GetCostAndUsage"], [awsError("AccessDeniedException", "User not enabled for cost explorer access"), "Open it once"],
    [awsError("DataUnavailableException"), "doesn't have cost data"], [awsError("InternalError"), "InternalError"],
  ];
  for (const [error, words] of cases) {
    const report = await runAll(healthyWorld().on("ce:GetCostAndUsage", error));
    assert.ok(unavailable(report)!.includes(words), words);
    assert.ok(report.findings.length === CHECKS.length && report.grade === "A");
    assert.ok(renderText(report).includes("Not shown:") && renderMarkdown(report).includes("Not shown:"));
    assert.equal(JSON.parse(renderJson(report)).bill.available, false);
  }
});

test("a management account's bill says it covers the whole organization", async () => {
  const rows: BillRows = [[RDS, "InstanceUsage:x", 10, 10]];
  const own = demoWorld().on("ce:GetCostAndUsage", bill(rows)).on("organizations:DescribeOrganization", { Organization: { MasterAccountId: ACCOUNT_ID } });
  assert.ok(renderText(await runAll(own)).includes("every account in your organization"));
  own.on("organizations:DescribeOrganization", { Organization: { MasterAccountId: "210987654321" } });
  assert.ok(!renderText(await runAll(own)).includes("every account in your organization"));
});

test("names from AWS can't put control characters on the screen or break a table", async () => {
  const world = healthyWorld().on("ce:GetCostAndUsage", bill([["Odd \x1b[31m| Service", "x\ny", 10, 0]]));
  const report = await runAll(world);
  assert.ok(!renderText(report).includes("\x1b"));
  assert.ok(renderMarkdown(report).includes("Odd ?[31m\\| Service"));
});

test("AWS's own alerts: counts only what applies and could be checked", async () => {
  assert.deepEqual(costAlerts(await runAll(healthyWorld())), { on: 3, of: 3, missing: [] });
  assert.deepEqual(costAlerts(await runAll(healthyWorld().on("budgets:DescribeBudgets", { Budgets: [] }))), { on: 1, of: 2, missing: ["a budget"] });
  assert.equal(costAlerts(await runAll(healthyWorld(), { only: ["root.mfa"] })), undefined);
});

test("every check says what it means in plain words", () => {
  for (const c of CHECKS) assert.ok(c.plain.endsWith(".") && !/\b(SCP|IAM|MFA|NAT|EBS|RDS)\b/.test(c.plain), c.id);
});

test("databases: idle ones come first, and every other one says if it's used", async () => {
  const db = (DBInstanceIdentifier: string, DBInstanceClass: string, Engine: string, MultiAZ = false) => ({ DBInstanceIdentifier, DBInstanceClass, Engine, MultiAZ, DBInstanceStatus: "available", AllocatedStorage: 0 });
  const world = healthyWorld()
    .perRegion("rds:DescribeDBInstances", { "us-east-1": { DBInstances: [db("busy", "db.r6g.large", "mysql", true), db("graph", "db.r5.large", "neptune"), db("quiet", "db.r6g.large", "postgres", true), db("flex", "db.serverless", "aurora-postgresql")] } })
    .on("cloudwatch:GetMetricStatistics", (_: string, p: any) => {
      const id = p.Dimensions[0].Value;
      return { Datapoints: id === "graph" ? [] : [{ Maximum: id === "busy" ? 5 : 0 }] };
    });
  const f = (await runAll(world)).findings.find((x) => x.id === "rds.idle_instances")!;
  assert.equal(f.summary, "2 of 4 database instance(s) had zero connections in the last 7 days.");
  assert.deepEqual(f.resources, [
    "us-east-1  quiet  db.r6g.large postgres multi-AZ  ~$328/mo  [IDLE: 0 connections in 7d]",
    "us-east-1  flex  db.serverless aurora-postgresql  cost varies with use  [IDLE: 0 connections in 7d]",
    "us-east-1  busy  db.r6g.large mysql multi-AZ  ~$314/mo  [in use]",
    "us-east-1  graph  db.r5.large neptune  ~$254/mo  [can't tell if it's used]",
  ]);
  assert.equal(f.lowerBound, true);
});
