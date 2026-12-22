// Per-check logic, driven by small changes to a healthy simulated account.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { CHECKS, isAiBudget, SEVERITIES } from "../src/checks.ts";
import { failing } from "../src/report.ts";
import { ACCOUNT_ID, awsError, daysAgo, healthyWorld, iamUser, instance, key, noEndpoint, World, demoWorld } from "./fakes.ts";
import { runAll, runCheck } from "./helpers.ts";

const approx = (actual: number | undefined, expected: number, rel = 1e-6) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= Math.abs(expected) * rel, `${actual} is not about ${expected}`);

let healthy: World;
beforeEach(() => { healthy = healthyWorld(); });

test("a healthy account gets an A", async () => {
  const report = await runAll(healthy);
  assert.equal(report.grade, "A");
  // The only thing a "healthy" simulated account trips is an enabled-but-unused opt-in region.
  assert.deepEqual(failing(report).map((f) => f.id), ["regions.enabled_vs_used"]);
  assert.ok(report.findings.every((f) => f.status !== "ERROR" && f.status !== "SKIPPED"));
});

test("every check has its details", () => {
  const ids = CHECKS.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length >= 20);
  for (const c of CHECKS) assert.ok(SEVERITIES.includes(c.severity) && c.why && c.fix && c.title && c.category, c.id);
});

describe("cost guardrails", () => {
  test("no budgets", async () => {
    healthy.on("budgets:DescribeBudgets", { Budgets: [] });
    const f = await runCheck(healthy, "budgets.none");
    assert.deepEqual([f.status, f.severity], ["FAIL", "HIGH"]);
    assert.ok(f.fix.includes("aws budgets create-budget"));
    assert.ok(!f.fix.includes(ACCOUNT_ID)); // the fix uses $(aws sts ...), so it's safe to paste publicly
  });

  test("NotFoundException from Budgets means none", async () => {
    healthy.on("budgets:DescribeBudgets", awsError("NotFoundException"));
    assert.equal((await runCheck(healthy, "budgets.none")).status, "FAIL");
  });

  test("only usage budgets", async () => {
    healthy.on("budgets:DescribeBudgets", { Budgets: [{ BudgetName: "ec2-hours", BudgetType: "USAGE", TimeUnit: "MONTHLY" }] });
    const f = await runCheck(healthy, "budgets.none");
    assert.ok(f.status === "FAIL" && f.summary.includes("none is a COST budget"));
  });

  test("no anomaly monitors", async () => {
    healthy.on("ce:GetAnomalyMonitors", { AnomalyMonitors: [] });
    const f = await runCheck(healthy, "ce.anomaly_detection");
    assert.ok(f.status === "FAIL" && f.summary.includes("No Cost Anomaly"));
  });

  test("an anomaly monitor without a subscription", async () => {
    healthy.on("ce:GetAnomalySubscriptions", { AnomalySubscriptions: [] });
    const f = await runCheck(healthy, "ce.anomaly_detection");
    assert.ok(f.status === "FAIL" && f.summary.includes("nobody is notified"));
  });

  test("anomaly monitors over several pages", async () => {
    const pages: Record<string, unknown> = {
      first: { AnomalyMonitors: [{ MonitorName: "a" }], NextPageToken: "p2" },
      p2: { AnomalyMonitors: [{ MonitorName: "b" }] },
    };
    healthy.on("ce:GetAnomalyMonitors", (_: string, { NextPageToken }: { NextPageToken?: string }) => pages[NextPageToken ?? "first"]);
    const f = await runCheck(healthy, "ce.anomaly_detection");
    assert.ok(f.status === "PASS" && f.summary.includes("2 monitor(s)"));
  });

  test("no AI budget although Bedrock is used", async () => {
    healthy.on("budgets:DescribeBudgets", { Budgets: [{ BudgetName: "monthly", BudgetType: "COST", TimeUnit: "MONTHLY" }] });
    healthy.perRegion("cloudwatch:ListMetrics", { "eu-west-1": { Metrics: [{ Namespace: "AWS/Bedrock" }] } });
    const f = await runCheck(healthy, "ai.cost_budgets");
    assert.deepEqual([f.status, f.severity], ["FAIL", "MEDIUM"]);
    assert.ok(f.summary.includes("eu-west-1"));
  });

  test("no AI budget and no Bedrock use is only worth a look", async () => {
    healthy.on("budgets:DescribeBudgets", { Budgets: [{ BudgetName: "monthly", BudgetType: "COST", TimeUnit: "MONTHLY" }] });
    assert.equal((await runCheck(healthy, "ai.cost_budgets")).status, "INFO");
  });

  for (const budget of [
    { BudgetName: "AI-spend", BudgetType: "COST", TimeUnit: "MONTHLY" },
    { BudgetName: "genai-cap", BudgetType: "COST", TimeUnit: "MONTHLY" },
    { BudgetName: "x", BudgetType: "COST", TimeUnit: "MONTHLY", CostFilters: { Service: ["Claude Opus (Amazon Bedrock Edition)"] } },
    { BudgetName: "x", BudgetType: "COST", TimeUnit: "MONTHLY", FilterExpression: { Dimensions: { Key: "SERVICE", Values: ["Amazon Bedrock"] } } },
  ]) {
    test(`recognizes an AI budget: ${JSON.stringify(budget).slice(0, 70)}`, async () => {
      healthy.on("budgets:DescribeBudgets", { Budgets: [budget] });
      assert.equal((await runCheck(healthy, "ai.cost_budgets")).status, "PASS");
    });
  }

  test("budget names that merely contain 'ai' don't count", () => {
    assert.ok(!isAiBudget({ BudgetName: "maintenance" } as never));
    assert.ok(!isAiBudget({ BudgetName: "email-campaign" } as never));
  });
});

describe("visibility and detection", () => {
  test("no trails", async () => {
    healthy.on("cloudtrail:DescribeTrails", { trailList: [] });
    const f = await runCheck(healthy, "cloudtrail.multi_region");
    assert.deepEqual([f.status, f.summary], ["FAIL", "No CloudTrail trails exist."]);
  });

  test("a single-region trail", async () => {
    healthy.on("cloudtrail:DescribeTrails", { trailList: [{ Name: "local", TrailARN: "arn:t", IsMultiRegionTrail: false }] });
    const f = await runCheck(healthy, "cloudtrail.multi_region");
    assert.ok(f.status === "FAIL" && f.resources.includes("local: single-region"));
  });

  test("a trail that isn't logging", async () => {
    healthy.on("cloudtrail:GetTrailStatus", { IsLogging: false });
    const f = await runCheck(healthy, "cloudtrail.multi_region");
    assert.ok(f.status === "FAIL" && f.resources[0]!.includes("logging is stopped"));
  });

  test("a trail that only records reads", async () => {
    healthy.on("cloudtrail:GetEventSelectors", { EventSelectors: [{ ReadWriteType: "ReadOnly", IncludeManagementEvents: true }] });
    assert.equal((await runCheck(healthy, "cloudtrail.multi_region")).status, "FAIL");
  });

  test("advanced event selectors", async () => {
    healthy.on("cloudtrail:GetEventSelectors", { AdvancedEventSelectors: [{ Name: "m", FieldSelectors: [{ Field: "eventCategory", Equals: ["Management"] }] }] });
    assert.equal((await runCheck(healthy, "cloudtrail.multi_region")).status, "PASS");
    healthy.on("cloudtrail:GetEventSelectors", { AdvancedEventSelectors: [{ Name: "m", FieldSelectors: [
      { Field: "eventCategory", Equals: ["Management"] }, { Field: "readOnly", Equals: ["true"] }] }] });
    assert.equal((await runCheck(healthy, "cloudtrail.multi_region")).status, "FAIL");
  });

  test("an organization trail's status is hidden from member accounts", async () => {
    healthy.on("cloudtrail:DescribeTrails", { trailList: [{
      Name: "org", TrailARN: "arn:aws:cloudtrail:us-east-1:999:trail/org", IsMultiRegionTrail: true, IsOrganizationTrail: true, HomeRegion: "us-east-1" }] });
    healthy.on("cloudtrail:GetTrailStatus", awsError("TrailNotFoundException"));
    const f = await runCheck(healthy, "cloudtrail.multi_region");
    assert.ok(f.status === "PASS" && f.notes.length);
  });

  test("GuardDuty off everywhere", async () => {
    healthy.on("guardduty:ListDetectors", { DetectorIds: [] });
    const f = await runCheck(healthy, "guardduty.enabled");
    assert.deepEqual([f.status, f.severity, f.resources.length], ["FAIL", "HIGH", 4]);
  });

  test("GuardDuty on in some regions", async () => {
    healthy.perRegion("guardduty:ListDetectors", { "us-east-1": { DetectorIds: ["d"] } });
    const f = await runCheck(healthy, "guardduty.enabled");
    assert.deepEqual([f.status, f.severity], ["FAIL", "MEDIUM"]);
    assert.ok(!f.resources.includes("us-east-1"));
  });

  test("a suspended GuardDuty detector", async () => {
    healthy.on("guardduty:GetDetector", { Status: "DISABLED", ServiceRole: "x" });
    assert.equal((await runCheck(healthy, "guardduty.enabled")).status, "FAIL");
  });
});

describe("credential hygiene", () => {
  test("root access keys", async () => {
    healthy.on("iam:GetAccountSummary", { SummaryMap: { AccountAccessKeysPresent: 1, AccountMFAEnabled: 1 } });
    const f = await runCheck(healthy, "root.access_keys");
    assert.deepEqual([f.status, f.severity], ["FAIL", "CRITICAL"]);
  });

  test("root without MFA", async () => {
    healthy.on("iam:GetAccountSummary", { SummaryMap: { AccountAccessKeysPresent: 0, AccountMFAEnabled: 0 } });
    const f = await runCheck(healthy, "root.mfa");
    assert.deepEqual([f.status, f.severity, f.notes.length], ["FAIL", "HIGH", 0]);
  });

  test("root without MFA in an organization mentions central root access", async () => {
    healthy.on("iam:GetAccountSummary", { SummaryMap: { AccountMFAEnabled: 0 } });
    healthy.on("organizations:DescribeOrganization", { Organization: { Id: "o-1", MasterAccountId: "999999999999" } });
    const f = await runCheck(healthy, "root.mfa");
    assert.ok(f.status === "FAIL" && f.notes[0]!.includes("centralized root access"));
  });

  test("an old access key, masked", async () => {
    healthy.on("iam:ListAccessKeys", { AccessKeyMetadata: [key("AKIAOLDKEY0000000XYZ", 200)] });
    const f = await runCheck(healthy, "iam.old_access_keys");
    assert.equal(f.status, "FAIL");
    assert.ok(f.resources[0]!.includes("AKIA…0XYZ") && !f.resources[0]!.includes("AKIAOLDKEY0000000XYZ"));
  });

  test("an old inactive key is ignored", async () => {
    healthy.on("iam:ListAccessKeys", { AccessKeyMetadata: [key("AKIAOLDKEY0000000XYZ", 200, "Inactive")] });
    assert.equal((await runCheck(healthy, "iam.old_access_keys")).status, "PASS");
  });

  test("the key age limit can be changed", async () => {
    healthy.on("iam:ListAccessKeys", { AccessKeyMetadata: [key("AKIAKEY00000000000AB", 45)] });
    assert.equal((await runCheck(healthy, "iam.old_access_keys")).status, "PASS");
    assert.equal((await runCheck(healthy, "iam.old_access_keys", { keyAgeDays: 30 })).status, "FAIL");
  });

  const adminPolicy = { AttachedPolicies: [{ PolicyName: "AdministratorAccess", PolicyArn: "arn:aws:iam::aws:policy/AdministratorAccess" }] };

  test("an admin user with a key", async () => {
    healthy.on("iam:ListAttachedUserPolicies", adminPolicy);
    const f = await runCheck(healthy, "iam.admin_keys");
    assert.deepEqual([f.status, f.severity], ["FAIL", "HIGH"]);
    assert.ok(f.resources[0]!.includes("AdministratorAccess"));
  });

  test("an admin user through a group", async () => {
    healthy.on("iam:ListAttachedUserPolicies", { AttachedPolicies: [] });
    healthy.on("iam:ListGroupsForUser", { Groups: [{ GroupName: "admins", GroupId: "AGPAEXAMPLE0000000001", Arn: "arn:aws:iam::1:group/admins", Path: "/", CreateDate: daysAgo(1) }] });
    healthy.on("iam:ListAttachedGroupPolicies", { AttachedPolicies: [{ PolicyName: "PowerUserAccess", PolicyArn: "arn:aws:iam::aws:policy/PowerUserAccess" }] });
    const f = await runCheck(healthy, "iam.admin_keys");
    assert.ok(f.status === "FAIL" && f.resources[0]!.includes("PowerUserAccess"));
  });

  test("an admin without keys is fine", async () => {
    healthy.on("iam:ListAccessKeys", { AccessKeyMetadata: [] });
    healthy.on("iam:ListAttachedUserPolicies", adminPolicy);
    assert.equal((await runCheck(healthy, "iam.admin_keys")).status, "PASS");
  });

  test("a customer policy named like an admin policy isn't flagged", async () => {
    healthy.on("iam:ListAttachedUserPolicies", { AttachedPolicies: [{ PolicyName: "AdministratorAccess", PolicyArn: "arn:aws:iam::123456789012:policy/team/AdministratorAccessLite" }] });
    assert.equal((await runCheck(healthy, "iam.admin_keys")).status, "PASS");
  });

  test("the admin check is skipped when policies can't be read", async () => {
    healthy.deny("iam:ListAttachedUserPolicies");
    assert.equal((await runCheck(healthy, "iam.admin_keys")).status, "SKIPPED");
  });

  test("unused keys", async () => {
    healthy.on("iam:ListUsers", { Users: [iamUser("a"), iamUser("b")] });
    const keys: Record<string, unknown> = { a: [key("AKIANEVERUSED0000001", 30)], b: [key("AKIASTALEKEY00000002", 300)] };
    healthy.on("iam:ListAccessKeys", (_: string, { UserName }: { UserName: string }) => ({ AccessKeyMetadata: keys[UserName] }));
    const last: Record<string, Date | undefined> = { AKIANEVERUSED0000001: undefined, AKIASTALEKEY00000002: daysAgo(120) };
    healthy.on("iam:GetAccessKeyLastUsed", (_: string, { AccessKeyId }: { AccessKeyId: string }) => ({
      UserName: "x", AccessKeyLastUsed: { Region: "N/A", ServiceName: "N/A", ...(last[AccessKeyId] ? { LastUsedDate: last[AccessKeyId] } : {}) },
    }));
    const f = await runCheck(healthy, "iam.unused_keys");
    assert.ok(f.status === "FAIL" && f.resources.length === 2);
    assert.ok(f.resources.some((r) => r.includes("never used")));
  });

  test("a brand-new unused key is fine", async () => {
    healthy.on("iam:ListAccessKeys", { AccessKeyMetadata: [key("AKIANEWKEY0000000001", 2)] });
    healthy.on("iam:GetAccessKeyLastUsed", { UserName: "x", AccessKeyLastUsed: { Region: "N/A", ServiceName: "N/A" } });
    assert.equal((await runCheck(healthy, "iam.unused_keys")).status, "PASS");
  });
});

const setInstances = (world: World, mapping: Record<string, unknown[]>) =>
  world.perRegion("ec2:DescribeInstances", Object.fromEntries(Object.entries(mapping).map(([r, list]) => [r, { Reservations: [{ Instances: list }] }])));

describe("expensive resources", () => {
  test("a GPU instance is flagged with its cost", async () => {
    setInstances(healthy, { "us-east-1": [instance("i-1", "p4d.24xlarge", 2, "vpc-app"), instance("i-2", "t3.micro", 2, "vpc-app")] });
    const f = await runCheck(healthy, "ec2.expensive_instances");
    assert.deepEqual([f.status, f.severity, f.resources.length], ["FAIL", "HIGH", 1]);
    assert.ok(f.resources[0]!.includes("p4d.24xlarge"));
    approx(f.monthlyUsd, 21.96 * 730);
  });

  test("expensive instances across regions", async () => {
    setInstances(healthy, { "us-east-1": [instance("i-1", "m5.metal", 1, "vpc-app")], "eu-west-1": [instance("i-2", "g6.xlarge", 1)] });
    const f = await runCheck(healthy, "ec2.expensive_instances");
    assert.ok(f.resources.length === 2 && f.summary.includes("1 GPU"));
  });

  test("instances in an otherwise unused region", async () => {
    setInstances(healthy, { "us-east-1": [instance("i-1", "t3.small", 40, "vpc-app")], "eu-west-1": [instance("i-x", "c5.xlarge", 0.2)] });
    const f = await runCheck(healthy, "ec2.unexpected_regions");
    assert.deepEqual([f.status, f.severity], ["FAIL", "HIGH"]);
    assert.ok(f.summary.includes("eu-west-1"));
  });

  test("a GPU in an otherwise unused region is critical", async () => {
    setInstances(healthy, { "us-east-1": [instance("i-1", "t3.small", 40, "vpc-app")], "ap-southeast-3": [instance("i-x", "p3.16xlarge", 0.1)] });
    assert.equal((await runCheck(healthy, "ec2.unexpected_regions")).severity, "CRITICAL");
  });

  test("expected regions aren't flagged", async () => {
    setInstances(healthy, { "us-east-1": [instance("i-1", "t3.small", 40, "vpc-app")], "eu-west-1": [instance("i-x", "c5.xlarge", 0.2)] });
    assert.equal((await runCheck(healthy, "ec2.unexpected_regions", { expectedRegions: ["eu-west-1"] })).status, "PASS");
  });

  test("a region with its own VPC counts as used", async () => {
    setInstances(healthy, { "us-east-1": [instance("i-1", "t3.small", 40, "vpc-app")], "eu-west-1": [instance("i-x", "c5.xlarge", 0.2, "vpc-eu")] });
    healthy.perRegion("ec2:DescribeVpcs", { "us-east-1": { Vpcs: [{ VpcId: "vpc-app", IsDefault: false }] }, "eu-west-1": { Vpcs: [{ VpcId: "vpc-eu", IsDefault: false }] } });
    assert.equal((await runCheck(healthy, "ec2.unexpected_regions")).status, "PASS");
  });

  test("the busiest region counts as used when the home region is empty", async () => {
    // CloudShell opened in us-east-1, but everything lives in default VPCs in eu-west-1.
    healthy.perRegion("ec2:DescribeVpcs", {});
    setInstances(healthy, { "eu-west-1": [instance("i-1", "t3.small", 40), instance("i-2", "t3.small", 40)] });
    assert.equal((await runCheck(healthy, "ec2.unexpected_regions")).status, "PASS");
  });

  test("a SageMaker endpoint and notebook", async () => {
    healthy.perRegion("sagemaker:ListEndpoints", { "us-east-1": { Endpoints: [{ EndpointName: "llm", EndpointArn: "arn:e", CreationTime: daysAgo(3), LastModifiedTime: daysAgo(3), EndpointStatus: "InService" }] } });
    healthy.on("sagemaker:DescribeEndpoint", { EndpointName: "llm", EndpointArn: "arn:e", EndpointConfigName: "llm-cfg", EndpointStatus: "InService", CreationTime: daysAgo(3), LastModifiedTime: daysAgo(3) });
    healthy.on("sagemaker:DescribeEndpointConfig", { EndpointConfigName: "llm-cfg", EndpointConfigArn: "arn:c", CreationTime: daysAgo(3),
      ProductionVariants: [{ VariantName: "v", InstanceType: "ml.g5.xlarge", InitialInstanceCount: 2 }] });
    healthy.perRegion("sagemaker:ListNotebookInstances", { "eu-west-1": { NotebookInstances: [{ NotebookInstanceName: "nb", NotebookInstanceArn: "arn:n", InstanceType: "ml.t3.medium" }] } });
    const f = await runCheck(healthy, "sagemaker.running");
    assert.deepEqual([f.status, f.severity, f.resources.length], ["FAIL", "HIGH", 2]);
    approx(f.monthlyUsd, 1.006 * 1.3 * 730 * 2 + 0.0416 * 1.3 * 730, 1e-4);
  });

  test("a CPU training job is medium", async () => {
    healthy.perRegion("sagemaker:ListTrainingJobs", { "us-west-2": { TrainingJobSummaries: [{ TrainingJobName: "train-1", TrainingJobArn: "arn:t", CreationTime: daysAgo(1), TrainingJobStatus: "InProgress" }] } });
    const f = await runCheck(healthy, "sagemaker.running");
    assert.deepEqual([f.status, f.severity], ["FAIL", "MEDIUM"]);
  });

  test("Bedrock Provisioned Throughput", async () => {
    const summary = (name: string, units: number, status: string, extra = {}) => ({
      provisionedModelName: name, provisionedModelArn: "arn:" + name, modelArn: "arn:m", desiredModelArn: "arn:m", foundationModelArn: "arn:f",
      modelUnits: units, desiredModelUnits: units, status, creationTime: daysAgo(5), lastModifiedTime: daysAgo(5), ...extra });
    healthy.perRegion("bedrock:ListProvisionedModelThroughputs", { "us-east-1": { provisionedModelSummaries: [
      summary("pt-1", 2, "InService", { commitmentDuration: "OneMonth" }), summary("old", 1, "Failed")] } });
    const f = await runCheck(healthy, "bedrock.provisioned_throughput");
    assert.ok(f.status === "FAIL" && f.resources.length === 1 && f.lowerBound);
    approx(f.monthlyUsd, 20 * 2 * 730);
  });

  test("Bedrock unavailable everywhere passes", async () => {
    healthy.on("bedrock:ListProvisionedModelThroughputs", noEndpoint());
    const f = await runCheck(healthy, "bedrock.provisioned_throughput");
    assert.ok(f.status === "PASS" && f.summary.includes("isn't available"));
  });

  test("OpenSearch domains are worth a look", async () => {
    healthy.perRegion("opensearch:ListDomainNames", { "us-east-1": { DomainNames: [{ DomainName: "logs" }] } });
    healthy.on("opensearch:DescribeDomains", { DomainStatusList: [{ DomainId: "1", DomainName: "logs", ARN: "arn:d", ClusterConfig: {
      InstanceType: "r6g.large.search", InstanceCount: 2, DedicatedMasterEnabled: true, DedicatedMasterType: "m5.large.search", DedicatedMasterCount: 3 } }] });
    const f = await runCheck(healthy, "opensearch.domains");
    assert.equal(f.status, "INFO");
    approx(f.monthlyUsd, (0.1008 * 1.5 * 2 + 0.096 * 1.5 * 3) * 730);
  });

  test("OpenSearch domains are described five at a time", async () => {
    healthy.perRegion("opensearch:ListDomainNames", { "us-east-1": { DomainNames: Array.from({ length: 7 }, (_, i) => ({ DomainName: `domain-${i}` })) } });
    healthy.on("opensearch:DescribeDomains", (_: string, { DomainNames }: { DomainNames: string[] }) => ({
      DomainStatusList: DomainNames.map((n) => ({ DomainId: n, DomainName: n, ARN: "a", ClusterConfig: { InstanceType: "t3.small.search", InstanceCount: 1 } })) }));
    const f = await runCheck(healthy, "opensearch.domains");
    assert.equal(f.resources.length, 7);
    assert.deepEqual(healthy.calls.filter((c) => c.operation === "DescribeDomains").map((c) => c.params.DomainNames.length), [5, 2]);
  });
});

const setDatabase = (world: World, region: string, db: Record<string, unknown> = {}) => world.perRegion("rds:DescribeDBInstances", { [region]: { DBInstances: [{
  DBInstanceIdentifier: "db1", DBInstanceClass: "db.m5.large", Engine: "postgres", DBInstanceStatus: "available", MultiAZ: false, AllocatedStorage: 20, ...db }] } });

describe("idle and waste", () => {
  test("an idle database", async () => {
    setDatabase(healthy, "us-east-1", { MultiAZ: true });
    healthy.on("cloudwatch:GetMetricStatistics", { Label: "c", Datapoints: [{ Maximum: 0 }, { Maximum: 0 }] });
    const f = await runCheck(healthy, "rds.idle_instances");
    assert.deepEqual([f.status, f.severity], ["FAIL", "MEDIUM"]);
    approx(f.monthlyUsd, 0.096 * 1.7 * 730 * 2 + 20 * 0.115);
  });

  test("a busy database is worth a look", async () => {
    setDatabase(healthy, "us-east-1");
    healthy.on("cloudwatch:GetMetricStatistics", { Label: "c", Datapoints: [{ Maximum: 4 }] });
    assert.equal((await runCheck(healthy, "rds.idle_instances")).status, "INFO");
  });

  test("a database without metrics isn't called idle", async () => {
    setDatabase(healthy, "us-east-1");
    healthy.deny("cloudwatch:GetMetricStatistics");
    assert.equal((await runCheck(healthy, "rds.idle_instances")).status, "INFO");
  });

  test("a stopped database is ignored", async () => {
    setDatabase(healthy, "us-east-1", { DBInstanceStatus: "stopped" });
    assert.equal((await runCheck(healthy, "rds.idle_instances")).status, "PASS");
  });

  test("an idle NAT gateway", async () => {
    healthy.perRegion("ec2:DescribeNatGateways", { "us-west-2": { NatGateways: [{ NatGatewayId: "nat-1", VpcId: "vpc-x" }] } });
    healthy.on("cloudwatch:GetMetricStatistics", { Label: "b", Datapoints: [{ Sum: 0 }] });
    const f = await runCheck(healthy, "vpc.nat_gateways");
    assert.equal(f.status, "FAIL");
    approx(f.monthlyUsd, 0.045 * 730);
  });

  test("a busy NAT gateway is worth a look", async () => {
    healthy.perRegion("ec2:DescribeNatGateways", { "us-west-2": { NatGateways: [{ NatGatewayId: "nat-1", VpcId: "vpc-x" }] } });
    healthy.on("cloudwatch:GetMetricStatistics", { Label: "b", Datapoints: [{ Sum: 5e9 }] });
    const f = await runCheck(healthy, "vpc.nat_gateways");
    assert.ok(f.status === "INFO" && f.resources[0]!.includes("5.0 GB"));
  });

  test("unattached volumes: severity grows with cost", async () => {
    healthy.perRegion("ec2:DescribeVolumes", { "us-east-1": { Volumes: [{ VolumeId: "vol-1", Size: 100, VolumeType: "gp3", CreateTime: daysAgo(10) }] } });
    const f = await runCheck(healthy, "ebs.unattached_volumes");
    assert.deepEqual([f.status, f.severity, f.monthlyUsd], ["FAIL", "LOW", 8]);
    healthy.perRegion("ec2:DescribeVolumes", { "us-east-1": { Volumes: [{ VolumeId: "vol-1", Size: 2000, VolumeType: "gp2", CreateTime: daysAgo(10) }] } });
    assert.equal((await runCheck(healthy, "ebs.unattached_volumes")).severity, "MEDIUM");
  });

  test("idle Elastic IPs", async () => {
    healthy.perRegion("ec2:DescribeAddresses", { "us-east-1": { Addresses: [
      { AllocationId: "eipalloc-1", PublicIp: "203.0.113.1" },
      { AllocationId: "eipalloc-2", PublicIp: "203.0.113.2", AssociationId: "eipassoc-1", InstanceId: "i-1" }] } });
    const f = await runCheck(healthy, "ec2.idle_elastic_ips");
    assert.ok(f.status === "FAIL" && f.resources.length === 1);
    approx(f.monthlyUsd, 3.65);
  });

  test("old snapshots", async () => {
    healthy.perRegion("ec2:DescribeSnapshots", { "eu-west-1": { Snapshots: [
      { SnapshotId: "snap-old", VolumeSize: 200, StartTime: daysAgo(400) }, { SnapshotId: "snap-new", VolumeSize: 999, StartTime: daysAgo(3) }] } });
    const f = await runCheck(healthy, "ebs.old_snapshots");
    assert.equal(f.status, "FAIL");
    approx(f.monthlyUsd, 10);
  });

  test("a few tiny old snapshots pass", async () => {
    healthy.perRegion("ec2:DescribeSnapshots", { "eu-west-1": { Snapshots: [{ SnapshotId: "s", VolumeSize: 8, StartTime: daysAgo(400) }] } });
    assert.equal((await runCheck(healthy, "ebs.old_snapshots")).status, "PASS");
  });
});

describe("blast radius", () => {
  test("high GPU quotas", async () => {
    healthy.perRegion("service-quotas:GetServiceQuota", { "us-west-2": { Quota: { Value: 384 } } });
    const f = await runCheck(healthy, "quotas.gpu");
    assert.ok(f.status === "FAIL" && f.resources.length === 2);
  });

  test("a GPU quota that doesn't apply", async () => {
    healthy.on("service-quotas:GetServiceQuota", awsError("NoSuchResourceException"));
    assert.equal((await runCheck(healthy, "quotas.gpu")).status, "PASS");
  });

  test("all regions in use is worth a look", async () => {
    setInstances(healthy, Object.fromEntries(["ap-southeast-3", "eu-west-1", "us-east-1", "us-west-2"].map((r) => [r, [instance("i-" + r, "t3.micro", 3)]])));
    const f = await runCheck(healthy, "regions.enabled_vs_used");
    assert.ok(f.status === "INFO" && f.summary.includes("4 in use"));
  });

  test("spend limits in an organization", async () => {
    healthy.on("organizations:DescribeOrganization", { Organization: { Id: "o-1", MasterAccountId: ACCOUNT_ID } });
    const f = await runCheck(healthy, "account.spend_limits");
    assert.ok(f.status === "INFO" && f.summary.includes("management account"));
  });

  test("spend limits for a standalone account", async () => {
    const f = await runCheck(healthy, "account.spend_limits");
    assert.ok(f.status === "INFO" && f.summary.includes("Not in an AWS Organization"));
  });
});

test("the demo account", async () => {
  const report = await runAll(demoWorld());
  const fails = Object.fromEntries(failing(report).map((f) => [f.id, f.severity]));
  assert.equal(fails["ec2.expensive_instances"], "HIGH");
  assert.equal(fails["ec2.unexpected_regions"], "HIGH");
  assert.equal(fails["iam.admin_keys"], "HIGH");
  assert.ok(!("root.mfa" in fails));
  assert.equal(report.grade, "F");
  assert.equal(report.score, 38);
  assert.ok(report.findings.reduce((s, f) => s + (f.status === "FAIL" ? f.monthlyUsd ?? 0 : 0), 0) > 4000);
});
