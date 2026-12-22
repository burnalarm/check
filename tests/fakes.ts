// A simulated AWS account for the tests and the README sample. Nothing here touches the network.
//
// Calls go through the real AWS SDK clients, including the read-only guard. A middleware placed right
// after the guard answers each call from the World, so no request is ever signed or sent.
import { STSServiceException } from "@aws-sdk/client-sts";
import type { InitializeMiddleware, MiddlewareStack } from "@smithy/types";
import type { Options, Service } from "../src/scanner.ts";

export const NOW = new Date("2026-12-20T12:00:00Z");
export const ACCOUNT_ID = "123456789012";
export const REGIONS = ["ap-southeast-3", "eu-west-1", "us-east-1", "us-west-2"];
export const OPT_IN_REGIONS = ["ap-southeast-3"];

export const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

/** An error as AWS would return it, such as AccessDeniedException. */
export function awsError(code: string, message = code): Error {
  return new STSServiceException({ name: code, $fault: "client", $metadata: { httpStatusCode: 400 }, message });
}
export const denied = () => awsError("AccessDeniedException", "not authorized");
/** What a call to a service that doesn't exist in a region looks like: the address doesn't resolve. */
export const noEndpoint = (host = "bedrock.ap-southeast-3.amazonaws.com") =>
  Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND", name: "Error" });

type Params = Record<string, any>;
type Handler = (region: string, params: Params) => any;
export interface Call { service: string; region: string; operation: string; params: Params }

const clone = <T,>(value: T): T => structuredClone(value);

/** A configurable fake account: "service:Operation" -> handler(region, params). */
export class World {
  handlers = new Map<string, Handler>();
  calls: Call[] = [];

  /** Answer with a value (the same everywhere), an error, or a function of (region, params). */
  on(key: string, value: unknown): this {
    if (typeof value === "function") this.handlers.set(key, value as Handler);
    else if (value instanceof Error) this.handlers.set(key, () => { throw value; });
    else this.handlers.set(key, () => clone(value));
    return this;
  }

  /** Answer per region. Regions not listed get the default, or an empty response. */
  perRegion(key: string, mapping: Record<string, unknown>, fallback?: unknown): this {
    this.handlers.set(key, (region) => {
      const value = region in mapping ? mapping[region] : fallback;
      if (value instanceof Error) throw value;
      return clone(value ?? EMPTY[key]);
    });
    return this;
  }

  deny(key: string, regions?: string[]): this {
    return regions ? this.perRegion(key, Object.fromEntries(regions.map((r) => [r, denied()]))) : this.on(key, denied());
  }

  call(service: string, region: string, operation: string, params: Params): any {
    const key = `${service}:${operation}`;
    this.calls.push({ service, region, operation, params });
    const handler = this.handlers.get(key);
    if (handler) return handler(region, params);
    if (!(key in EMPTY)) throw new Error(`No fake response registered for ${key}`);
    return clone(EMPTY[key]);
  }

  /** Scanner options that answer every AWS call from this world. */
  options(overrides: Partial<Options> = {}): Partial<Options> {
    return {
      now: NOW,
      onClient: (client, service: Service, region: string) => {
        const answer: InitializeMiddleware<object, object> = (_next, context) => async (args) => {
          const params = Object.fromEntries(Object.entries(args.input as Params).filter(([, v]) => v !== undefined));
          const output = await this.call(service, region, (context.commandName ?? "").replace(/Command$/, ""), params);
          return { output: { $metadata: {}, ...output }, response: {} };
        };
        (client.middlewareStack as MiddlewareStack<object, object>).add(answer, { step: "initialize", priority: "low", name: "fakeAws" });
      },
      ...overrides,
    };
  }
}

// Empty but valid responses for every call the scanner makes.
export const EMPTY: Record<string, any> = {
  "sts:GetCallerIdentity": { Account: ACCOUNT_ID, Arn: `arn:aws:sts::${ACCOUNT_ID}:assumed-role/Admin/cloudshell`, UserId: "AROAEXAMPLE:cloudshell" },
  "ec2:DescribeRegions": { Regions: REGIONS.map((r) => ({ RegionName: r, OptInStatus: OPT_IN_REGIONS.includes(r) ? "opted-in" : "opt-in-not-required" })) },
  "budgets:DescribeBudgets": { Budgets: [] },
  "ce:GetAnomalyMonitors": { AnomalyMonitors: [] },
  "ce:GetAnomalySubscriptions": { AnomalySubscriptions: [] },
  "ce:GetCostAndUsage": { ResultsByTime: [] },
  "cloudtrail:DescribeTrails": { trailList: [] },
  "cloudtrail:GetTrailStatus": { IsLogging: true },
  "cloudtrail:GetEventSelectors": { EventSelectors: [{ ReadWriteType: "All", IncludeManagementEvents: true }] },
  "guardduty:ListDetectors": { DetectorIds: [] },
  "guardduty:GetDetector": { Status: "ENABLED", ServiceRole: "x" },
  "iam:GetAccountSummary": { SummaryMap: { AccountMFAEnabled: 1, AccountAccessKeysPresent: 0 } },
  "iam:ListUsers": { Users: [] },
  "iam:ListAccessKeys": { AccessKeyMetadata: [] },
  "iam:GetAccessKeyLastUsed": { UserName: "x", AccessKeyLastUsed: { Region: "N/A", ServiceName: "N/A" } },
  "iam:ListAttachedUserPolicies": { AttachedPolicies: [] },
  "iam:ListGroupsForUser": { Groups: [] },
  "iam:ListAttachedGroupPolicies": { AttachedPolicies: [] },
  "organizations:DescribeOrganization": {},
  "ec2:DescribeInstances": { Reservations: [] },
  "ec2:DescribeVpcs": { Vpcs: [{ VpcId: "vpc-default", IsDefault: true }] },
  "ec2:DescribeVolumes": { Volumes: [] },
  "ec2:DescribeAddresses": { Addresses: [] },
  "ec2:DescribeNatGateways": { NatGateways: [] },
  "ec2:DescribeSnapshots": { Snapshots: [] },
  "rds:DescribeDBInstances": { DBInstances: [] },
  "sagemaker:ListEndpoints": { Endpoints: [] },
  "sagemaker:ListNotebookInstances": { NotebookInstances: [] },
  "sagemaker:ListTrainingJobs": { TrainingJobSummaries: [] },
  "bedrock:ListProvisionedModelThroughputs": { provisionedModelSummaries: [] },
  "cloudwatch:ListMetrics": { Metrics: [] },
  "cloudwatch:GetMetricStatistics": { Label: "x", Datapoints: [] },
  "opensearch:ListDomainNames": { DomainNames: [] },
  "service-quotas:GetServiceQuota": { Quota: { Value: 32 } },
};

/**
 * A Cost Explorer answer: rows of [service, usage type, this month, last month]. This month is the later period asked for.
 * Credits are rows of [record type, service, amount], and answer only the lookup that asks for them.
 */
export type BillRows = [string, string, number, number][];
export function bill(rows: BillRows, currentStart = "2026-12-01", credits: [string, string, number][] = []) {
  return (_: string, params: Params) => ({
    ResultsByTime: [{ TimePeriod: params.TimePeriod, Estimated: true, Groups: (params.Filter?.Dimensions ? credits.map(([type, service, amount]): BillRows[number] => [type, service, amount, amount]) : rows).map(([service, usage, now, before]) => ({
      Keys: [service, usage], Metrics: { UnblendedCost: { Amount: String(params.TimePeriod.Start === currentStart ? now : before), Unit: "USD" } },
    })) }],
  });
}

export const iamUser = (name: string) => ({ UserName: name, UserId: "AIDA" + name.toUpperCase().padEnd(17, "X").slice(0, 17), Arn: `arn:aws:iam::${ACCOUNT_ID}:user/${name}`, Path: "/", CreateDate: daysAgo(400) });
export const key = (AccessKeyId: string, createdDays: number, Status = "Active") => ({ AccessKeyId, Status, CreateDate: daysAgo(createdDays) });
export function instance(InstanceId: string, InstanceType: string, launchedDays: number, VpcId = "vpc-default", name?: string) {
  return { InstanceId, InstanceType, LaunchTime: daysAgo(launchedDays), VpcId, State: { Name: "running", Code: 16 }, ...(name ? { Tags: [{ Key: "Name", Value: name }] } : {}) };
}

/** An account that passes every check. */
export function healthyWorld(): World {
  return new World()
    .on("organizations:DescribeOrganization", awsError("AWSOrganizationsNotInUseException"))
    .on("budgets:DescribeBudgets", { Budgets: [
      { BudgetName: "monthly-cap", BudgetType: "COST", TimeUnit: "MONTHLY", BudgetLimit: { Amount: "100", Unit: "USD" } },
      { BudgetName: "bedrock-monthly", BudgetType: "COST", TimeUnit: "MONTHLY", CostFilters: { Service: ["Amazon Bedrock"] } },
    ] })
    .on("ce:GetAnomalyMonitors", { AnomalyMonitors: [{ MonitorName: "all", MonitorType: "DIMENSIONAL" }] })
    .on("ce:GetAnomalySubscriptions", { AnomalySubscriptions: [{ SubscriptionName: "daily", MonitorArnList: [], Subscribers: [], Frequency: "DAILY" }] })
    .on("cloudtrail:DescribeTrails", { trailList: [{
      Name: "management-events", TrailARN: `arn:aws:cloudtrail:us-east-1:${ACCOUNT_ID}:trail/management-events`, IsMultiRegionTrail: true, HomeRegion: "us-east-1",
    }] })
    .on("guardduty:ListDetectors", { DetectorIds: ["d-1"] })
    .on("iam:ListUsers", { Users: [iamUser("ci-deployer")] })
    .on("iam:ListAccessKeys", { AccessKeyMetadata: [key("AKIAHEALTHYKEY000001", 30)] })
    .on("iam:GetAccessKeyLastUsed", { UserName: "ci-deployer", AccessKeyLastUsed: { LastUsedDate: daysAgo(1), ServiceName: "s3", Region: "us-east-1" } })
    .on("iam:ListAttachedUserPolicies", { AttachedPolicies: [{ PolicyName: "Deploy", PolicyArn: `arn:aws:iam::${ACCOUNT_ID}:policy/Deploy` }] })
    .perRegion("ec2:DescribeInstances", { "us-east-1": { Reservations: [{ Instances: [instance("i-0aaaaaaaaaaaaaaa1", "t3.small", 40, "vpc-app")] }] } })
    .perRegion("ec2:DescribeVpcs", { "us-east-1": { Vpcs: [{ VpcId: "vpc-default", IsDefault: true }, { VpcId: "vpc-app", IsDefault: false }] } });
}

/** A realistic, slightly messy startup account, used for the README sample. */
export function demoWorld(): World {
  const w = healthyWorld();
  // The bill for December 1-18 matches the resources below. The two servers in ap-southeast-3 started today, so they aren't in it yet.
  w.on("ce:GetCostAndUsage", bill([
    ["Amazon Elastic Compute Cloud - Compute", "BoxUsage:t3.medium", 17.97, 17.97],
    ["Amazon Elastic Compute Cloud - Compute", "BoxUsage:g5.12xlarge", 1020.96, 0],
    ["Amazon Relational Database Service", "Multi-AZUsage:db.r6g.large", 194.4, 194.4],
    ["Amazon Relational Database Service", "RDS:Multi-AZ-GP3-Storage", 13.35, 13.35],
    ["Amazon Relational Database Service", "USW2-InstanceUsage:db.m5.large", 73.87, 73.87],
    ["Amazon Relational Database Service", "USW2-RDS:GP3-Storage", 3.34, 3.34],
    ["EC2 - Other", "NatGateway-Hours", 19.44, 19.44], ["EC2 - Other", "NatGateway-Bytes", 0.46, 0.51],
    ["EC2 - Other", "USW2-NatGateway-Hours", 19.44, 19.44],
    ["EC2 - Other", "EBS:VolumeUsage.gp3", 27.87, 28.8], ["EC2 - Other", "EBS:VolumeUsage", 5.81, 6],
    ["EC2 - Other", "EBS:SnapshotUsage", 14.23, 14.1],
    ["Amazon Virtual Private Cloud", "PublicIPv4:IdleAddress", 2.16, 2.16], ["Amazon Virtual Private Cloud", "PublicIPv4:InUseAddress", 6.48, 6.48],
    ["Amazon Bedrock", "USE1-Claude-output-tokens", 38.61, 12.08],
    ["AmazonCloudWatch", "DataProcessing-Bytes", 6.31, 5.9],
    ["Amazon Simple Storage Service", "TimedStorage-ByteHrs", 4.12, 4.02],
    ["Amazon GuardDuty", "PaidEventsAnalyzed", 1.94, 1.88],
    ["AWS IoT Core", "USE1-ConnectionMinutes", 3.1, 3.1],
    ["Amazon Route 53", "HostedZone", 0.5, 0.5], ["AWS Cost Explorer", "APIRequest", 0.05, 0],
  ], "2026-12-01", [["Credit", "Amazon Bedrock", -38.61]]));
  // Guardrails: one budget, but no AI budget although Bedrock is used.
  w.on("budgets:DescribeBudgets", { Budgets: [{ BudgetName: "monthly-cap", BudgetType: "COST", TimeUnit: "MONTHLY" }] });
  w.perRegion("cloudwatch:ListMetrics", { "us-east-1": { Metrics: [{ Namespace: "AWS/Bedrock", MetricName: "Invocations" }] } });
  // GuardDuty on in the home region only.
  w.perRegion("guardduty:ListDetectors", { "us-east-1": { DetectorIds: ["d-1"] } });
  // IAM: an old admin key used by a coding agent, plus a stale key.
  w.on("iam:ListUsers", { Users: [iamUser("alice"), iamUser("agent-bot"), iamUser("legacy-ci")] });
  const keys: Record<string, unknown[]> = {
    alice: [key("AKIAALICEKEY00000001", 20)], "agent-bot": [key("AKIAAGENTKEY0000007Q", 214)], "legacy-ci": [key("AKIALEGACYKEY000003Z", 610)],
  };
  w.on("iam:ListAccessKeys", (_: string, { UserName }: Params) => ({ AccessKeyMetadata: clone(keys[UserName]) }));
  const lastUsed: Record<string, Date> = {
    AKIAALICEKEY00000001: daysAgo(0.2), AKIAAGENTKEY0000007Q: daysAgo(0.01), AKIALEGACYKEY000003Z: daysAgo(190),
  };
  w.on("iam:GetAccessKeyLastUsed", (_: string, { AccessKeyId }: Params) => ({
    UserName: "x", AccessKeyLastUsed: { LastUsedDate: lastUsed[AccessKeyId], ServiceName: "ec2", Region: "us-east-1" },
  }));
  const admin = { AttachedPolicies: [{ PolicyName: "AdministratorAccess", PolicyArn: "arn:aws:iam::aws:policy/AdministratorAccess" }] };
  w.on("iam:ListAttachedUserPolicies", (_: string, { UserName }: Params) => (UserName === "agent-bot" ? clone(admin) : { AttachedPolicies: [] }));
  // Compute: a forgotten fine-tuning box, plus a surprise in an opt-in region.
  w.perRegion("ec2:DescribeInstances", {
    "us-east-1": { Reservations: [
      { Instances: [instance("i-0web00000000000a1", "t3.medium", 120, "vpc-app", "web-1")] },
      { Instances: [instance("i-0gpu00000000000b7", "g5.12xlarge", 9, "vpc-app", "llm-finetune")] },
    ] },
    "ap-southeast-3": { Reservations: [{ Instances: [instance("i-0x1f00000000000c1", "c5.4xlarge", 0.4), instance("i-0x1f00000000000c2", "c5.4xlarge", 0.4)] }] },
  });
  // Waste.
  w.perRegion("ec2:DescribeNatGateways", {
    "us-east-1": { NatGateways: [{ NatGatewayId: "nat-0app000000000001", VpcId: "vpc-app", State: "available" }] },
    "us-west-2": { NatGateways: [{ NatGatewayId: "nat-0old000000000002", VpcId: "vpc-staging", State: "available" }] },
  });
  w.perRegion("ec2:DescribeVpcs", {
    "us-east-1": { Vpcs: [{ VpcId: "vpc-default", IsDefault: true }, { VpcId: "vpc-app", IsDefault: false }] },
    "us-west-2": { Vpcs: [{ VpcId: "vpc-default", IsDefault: true }, { VpcId: "vpc-staging", IsDefault: false }] },
  });
  w.on("cloudwatch:GetMetricStatistics", (_: string, params: Params) => {
    const dims = Object.fromEntries((params.Dimensions ?? []).map((d: Params) => [d.Name, d.Value]));
    if (dims.NatGatewayId === "nat-0old000000000002") return { Label: "BytesOutToDestination", Datapoints: [{ Sum: 0 }] };
    if (dims.NatGatewayId === "nat-0app000000000001") return { Label: "BytesOutToDestination", Datapoints: [{ Sum: 2.1e9 }, { Sum: 1.9e9 }] };
    if (dims.DBInstanceIdentifier === "staging-db") return { Label: "DatabaseConnections", Datapoints: [{ Maximum: 0 }] };
    return { Label: "x", Datapoints: [{ Maximum: 12 }] };
  });
  w.perRegion("ec2:DescribeVolumes", { "us-east-1": { Volumes: [
    { VolumeId: "vol-0aaa00000000001", Size: 500, VolumeType: "gp3", CreateTime: daysAgo(95), State: "available" },
    { VolumeId: "vol-0aaa00000000002", Size: 100, VolumeType: "gp2", CreateTime: daysAgo(240), State: "available" },
  ] } });
  w.perRegion("ec2:DescribeAddresses", { "us-east-1": { Addresses: [{ AllocationId: "eipalloc-0abc000000001", PublicIp: "203.0.113.10" }] } });
  w.perRegion("ec2:DescribeSnapshots", { "us-east-1": { Snapshots: Array.from({ length: 24 }, (_, i) => ({
    SnapshotId: `snap-${String(i).padStart(4, "0")}`, VolumeSize: 100, StartTime: daysAgo(300 + i),
  })) } });
  w.perRegion("rds:DescribeDBInstances", {
    "us-east-1": { DBInstances: [{ DBInstanceIdentifier: "prod-db", DBInstanceClass: "db.r6g.large", Engine: "postgres", DBInstanceStatus: "available", MultiAZ: true, AllocatedStorage: 100 }] },
    "us-west-2": { DBInstances: [{ DBInstanceIdentifier: "staging-db", DBInstanceClass: "db.m5.large", Engine: "mysql", DBInstanceStatus: "available", MultiAZ: false, AllocatedStorage: 50 }] },
  });
  w.perRegion("service-quotas:GetServiceQuota", { "us-east-1": { Quota: { Value: 64 } } }, { Quota: { Value: 0 } });
  return w;
}
