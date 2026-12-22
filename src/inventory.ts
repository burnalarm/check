// What's in the account, fetched once per scan and shared by the checks that need it.
import { paginateListProvisionedModelThroughputs, type ProvisionedModelSummary } from "@aws-sdk/client-bedrock";
import { paginateDescribeBudgets, type Budget } from "@aws-sdk/client-budgets";
import { GetMetricStatisticsCommand, paginateListMetrics, type Statistic } from "@aws-sdk/client-cloudwatch";
import {
  DescribeAddressesCommand, paginateDescribeInstances, paginateDescribeNatGateways, paginateDescribeSnapshots,
  paginateDescribeVolumes, paginateDescribeVpcs, type Address, type NatGateway, type Snapshot, type Volume,
} from "@aws-sdk/client-ec2";
import { GetDetectorCommand, ListDetectorsCommand } from "@aws-sdk/client-guardduty";
import {
  GetAccessKeyLastUsedCommand, GetAccountSummaryCommand, paginateListAccessKeys, paginateListAttachedGroupPolicies,
  paginateListAttachedUserPolicies, paginateListGroupsForUser, paginateListUsers,
} from "@aws-sdk/client-iam";
import { DescribeDomainsCommand, ListDomainNamesCommand, type DomainStatus } from "@aws-sdk/client-opensearch";
import { DescribeOrganizationCommand, type Organization } from "@aws-sdk/client-organizations";
import { paginateDescribeDBInstances, type DBInstance } from "@aws-sdk/client-rds";
import {
  DescribeEndpointCommand, DescribeEndpointConfigCommand, paginateListEndpoints, paginateListNotebookInstances, paginateListTrainingJobs,
} from "@aws-sdk/client-sagemaker";
import { GetServiceQuotaCommand } from "@aws-sdk/client-service-quotas";
import { collect, errorCode, isAccessDenied, mapLimit, type Scanner } from "./scanner.ts";

export const GPU_QUOTA_CODES: Record<string, string> = {
  "L-417A185B": "Running On-Demand P instances",
  "L-DB2E81BA": "Running On-Demand G and VT instances",
};

export function budgets(sc: Scanner): Promise<Budget[]> {
  return sc.memo("budgets", async () => {
    try {
      return await collect(paginateDescribeBudgets({ client: sc.client("budgets", "us-east-1") }, { AccountId: sc.accountId }), (p) => p.Budgets);
    } catch (error) {
      if (errorCode(error) === "NotFoundException") return [];
      throw error;
    }
  });
}

export const accountSummary = (sc: Scanner) =>
  sc.memo("account summary", async () => (await sc.client("iam").send(new GetAccountSummaryCommand({}))).SummaryMap ?? {});

/** The organization, or null if the account isn't in one. */
export function organization(sc: Scanner): Promise<Organization | null> {
  return sc.memo("organization", async () => {
    try {
      return (await sc.client("organizations", "us-east-1").send(new DescribeOrganizationCommand({}))).Organization ?? {};
    } catch (error) {
      if (errorCode(error) === "AWSOrganizationsNotInUseException") return null;
      throw error;
    }
  });
}

export interface AccessKey { id: string; status?: string; created?: Date; lastUsed?: Date | "unknown" }
/** policies is null when they couldn't be read. */
export interface IamUser { name: string; keys: AccessKey[]; policies: string[] | null }

/** Read a value, or null if access is denied. */
async function unlessDenied<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    if (isAccessDenied(error)) return null;
    throw error;
  }
}

export function iamUsers(sc: Scanner): Promise<IamUser[]> {
  return sc.memo("iam users", async () => {
    const iam = sc.client("iam");
    const users = await collect(paginateListUsers({ client: iam }, {}), (p) => p.Users);
    const groupPolicies = (group: string) => sc.memo("group policies " + group, () => unlessDenied(() =>
      collect(paginateListAttachedGroupPolicies({ client: iam }, { GroupName: group }), (p) => p.AttachedPolicies?.map((a) => a.PolicyArn!))));

    return mapLimit(users, 8, async ({ UserName: name = "" }) => {
      const keys: AccessKey[] = [];
      for (const key of await collect(paginateListAccessKeys({ client: iam }, { UserName: name }), (p) => p.AccessKeyMetadata)) {
        let lastUsed: Date | "unknown" | undefined;
        if (key.Status === "Active") {
          const info = await unlessDenied(() => iam.send(new GetAccessKeyLastUsedCommand({ AccessKeyId: key.AccessKeyId })));
          lastUsed = info === null ? "unknown" : info.AccessKeyLastUsed?.LastUsedDate;
        }
        keys.push({ id: key.AccessKeyId ?? "", status: key.Status, created: key.CreateDate, lastUsed });
      }
      const policies = await unlessDenied(async () => {
        const arns = await collect(paginateListAttachedUserPolicies({ client: iam }, { UserName: name }), (p) => p.AttachedPolicies?.map((a) => a.PolicyArn!));
        for (const group of await collect(paginateListGroupsForUser({ client: iam }, { UserName: name }), (p) => p.Groups)) {
          const fromGroup = await groupPolicies(group.GroupName!);
          if (fromGroup === null) return null;
          arns.push(...fromGroup);
        }
        return arns;
      });
      return { name, keys, policies };
    });
  });
}

export interface Instance { id?: string; type: string; launch?: Date; vpc?: string; name?: string; spot: boolean }

export const instances = (sc: Scanner) => sc.regional("instances", async (region): Promise<Instance[]> => {
  const filters = [{ Name: "instance-state-name", Values: ["pending", "running"] }];
  const reservations = await collect(paginateDescribeInstances({ client: sc.client("ec2", region) }, { Filters: filters }), (p) => p.Reservations);
  return reservations.flatMap((r) => (r.Instances ?? []).map((i) => ({
    id: i.InstanceId, type: i.InstanceType ?? "", launch: i.LaunchTime, vpc: i.VpcId,
    name: i.Tags?.find((t) => t.Key === "Name")?.Value, spot: i.InstanceLifecycle === "spot",
  })));
});

export const vpcs = (sc: Scanner) => sc.regional("vpcs", async (region) =>
  (await collect(paginateDescribeVpcs({ client: sc.client("ec2", region) }, {}), (p) => p.Vpcs)).map((v) => ({ id: v.VpcId, default: Boolean(v.IsDefault) })));

export const volumes = (sc: Scanner) => sc.regional("volumes", (region): Promise<Volume[]> =>
  collect(paginateDescribeVolumes({ client: sc.client("ec2", region) }, { Filters: [{ Name: "status", Values: ["available"] }] }), (p) => p.Volumes));

export const addresses = (sc: Scanner) => sc.regional("addresses", async (region): Promise<Address[]> =>
  (await sc.client("ec2", region).send(new DescribeAddressesCommand({}))).Addresses ?? []);

export const natGateways = (sc: Scanner) => sc.regional("nat gateways", (region): Promise<NatGateway[]> =>
  collect(paginateDescribeNatGateways({ client: sc.client("ec2", region) }, { Filter: [{ Name: "state", Values: ["available", "pending"] }] }), (p) => p.NatGateways));

export const snapshots = (sc: Scanner) => sc.regional("snapshots", (region): Promise<Snapshot[]> =>
  collect(paginateDescribeSnapshots({ client: sc.client("ec2", region) }, { OwnerIds: ["self"] }), (p) => p.Snapshots));

export const databases = (sc: Scanner) => sc.regional("rds", (region): Promise<DBInstance[]> =>
  collect(paginateDescribeDBInstances({ client: sc.client("rds", region) }, {}), (p) => p.DBInstances));

export interface SageMakerResources {
  endpoints: { name: string; variants: { type: string; count: number }[] }[];
  notebooks: { name?: string; type?: string }[];
  training: (string | undefined)[];
}

export const sagemaker = (sc: Scanner) => sc.regional("sagemaker", async (region): Promise<SageMakerResources> => {
  const client = sc.client("sagemaker", region);
  const endpoints: SageMakerResources["endpoints"] = [];
  for (const endpoint of await collect(paginateListEndpoints({ client }, { StatusEquals: "InService" }), (p) => p.Endpoints)) {
    const name = endpoint.EndpointName ?? "";
    const variants = await unlessDenied(async () => {
      const { EndpointConfigName } = await client.send(new DescribeEndpointCommand({ EndpointName: name }));
      const config = await client.send(new DescribeEndpointConfigCommand({ EndpointConfigName }));
      return (config.ProductionVariants ?? []).filter((v) => v.InstanceType).map((v) => ({ type: v.InstanceType!, count: v.InitialInstanceCount ?? 1 }));
    });
    endpoints.push({ name, variants: variants ?? [] });
  }
  const notebooks = (await collect(paginateListNotebookInstances({ client }, { StatusEquals: "InService" }), (p) => p.NotebookInstances))
    .map((n) => ({ name: n.NotebookInstanceName, type: n.InstanceType }));
  const training = (await collect(paginateListTrainingJobs({ client }, { StatusEquals: "InProgress" }), (p) => p.TrainingJobSummaries))
    .map((t) => t.TrainingJobName);
  return { endpoints, notebooks, training };
});

export const bedrockThroughput = (sc: Scanner) => sc.regional("bedrock throughput", async (region): Promise<ProvisionedModelSummary[]> =>
  (await collect(paginateListProvisionedModelThroughputs({ client: sc.client("bedrock", region) }, {}), (p) => p.provisionedModelSummaries))
    .filter((pt) => ["InService", "Creating", "Updating"].includes(pt.status ?? "")));

/** Regions where Bedrock has invocation metrics, which means it was used in about the last two weeks. */
export const bedrockUsage = (sc: Scanner) => sc.regional("bedrock usage", async (region) =>
  (await collect(paginateListMetrics({ client: sc.client("cloudwatch", region) }, { Namespace: "AWS/Bedrock", MetricName: "Invocations" }), (p) => p.Metrics)).length > 0);

export const openSearchDomains = (sc: Scanner) => sc.regional("opensearch", async (region): Promise<DomainStatus[]> => {
  const client = sc.client("opensearch", region);
  const names = ((await client.send(new ListDomainNamesCommand({}))).DomainNames ?? []).map((d) => d.DomainName!);
  const domains: DomainStatus[] = [];
  for (let i = 0; i < names.length; i += 5) {
    domains.push(...((await client.send(new DescribeDomainsCommand({ DomainNames: names.slice(i, i + 5) }))).DomainStatusList ?? []));
  }
  return domains;
});

export const guardDuty = (sc: Scanner) => sc.regional("guardduty", async (region) => {
  const client = sc.client("guardduty", region);
  for (const DetectorId of (await client.send(new ListDetectorsCommand({}))).DetectorIds ?? []) {
    if ((await client.send(new GetDetectorCommand({ DetectorId }))).Status === "ENABLED") return true;
  }
  return false;
});

export const gpuQuotas = (sc: Scanner) => sc.regional("gpu quotas", async (region) => {
  const client = sc.client("service-quotas", region);
  const quotas: Record<string, number> = {};
  for (const QuotaCode of Object.keys(GPU_QUOTA_CODES)) {
    try {
      quotas[QuotaCode] = Number((await client.send(new GetServiceQuotaCommand({ ServiceCode: "ec2", QuotaCode }))).Quota?.Value);
    } catch (error) {
      if (errorCode(error) !== "NoSuchResourceException") throw error;
    }
  }
  return quotas;
});

/** The total (or maximum) of a CloudWatch statistic over the last week, or undefined with no data or no access. */
export async function metricStat(sc: Scanner, region: string, namespace: string, metric: string, dimension: string, value: string, statistic: "Maximum" | "Sum", days = 7): Promise<number | undefined> {
  const response = await unlessDenied(() => sc.client("cloudwatch", region).send(new GetMetricStatisticsCommand({
    Namespace: namespace, MetricName: metric, Dimensions: [{ Name: dimension, Value: value }],
    StartTime: new Date(sc.now.getTime() - days * 86_400_000), EndTime: sc.now, Period: 86_400, Statistics: [statistic as Statistic],
  })));
  const points = (response?.Datapoints ?? []).map((p) => p[statistic] ?? 0);
  if (!points.length) return undefined;
  return statistic === "Maximum" ? Math.max(...points) : points.reduce((a, b) => a + b, 0);
}
