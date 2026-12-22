// AWS clients with the read-only guard, shared inventory, and parallel region sweeps.
import { BedrockClient } from "@aws-sdk/client-bedrock";
import { BudgetsClient } from "@aws-sdk/client-budgets";
import { CloudTrailClient } from "@aws-sdk/client-cloudtrail";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { CostExplorerClient } from "@aws-sdk/client-cost-explorer";
import { EC2Client } from "@aws-sdk/client-ec2";
import { GuardDutyClient } from "@aws-sdk/client-guardduty";
import { IAMClient } from "@aws-sdk/client-iam";
import { OpenSearchClient } from "@aws-sdk/client-opensearch";
import { OrganizationsClient } from "@aws-sdk/client-organizations";
import { RDSClient } from "@aws-sdk/client-rds";
import { SageMakerClient } from "@aws-sdk/client-sagemaker";
import { ServiceQuotasClient } from "@aws-sdk/client-service-quotas";
import { STSClient } from "@aws-sdk/client-sts";
import type { InitializeMiddleware, MiddlewareStack } from "@smithy/types";
import { createHash } from "node:crypto";

export const VERSION = "0.2.1";

const CLIENTS = {
  bedrock: BedrockClient, budgets: BudgetsClient, cloudtrail: CloudTrailClient, cloudwatch: CloudWatchClient,
  ce: CostExplorerClient, ec2: EC2Client, guardduty: GuardDutyClient, iam: IAMClient, opensearch: OpenSearchClient,
  organizations: OrganizationsClient, rds: RDSClient, sagemaker: SageMakerClient, "service-quotas": ServiceQuotasClient, sts: STSClient,
};
export type Service = keyof typeof CLIENTS;
export type ClientFor<S extends Service> = InstanceType<(typeof CLIENTS)[S]>;
type AnyClient = ClientFor<Service>;

// ---- the read-only guard ---------------------------------------------------------

const READ_ONLY_PREFIXES = ["Describe", "List", "Get", "Lookup"];
// "Get" calls that mint credentials, reveal secrets or read customer data. The scanner never
// needs them, so the guard refuses them even though their names look read-only.
export const SENSITIVE_OPERATIONS = new Set([
  "GetAuthorizationToken", "GetClusterCredentials", "GetClusterCredentialsWithIAM", "GetConsoleOutput", "GetConsoleScreenshot",
  "GetCredentialReport", "GetCredentials", "GetCredentialsForIdentity", "GetDataKey", "GetFederationToken",
  "GetIdToken", "GetItem", "GetLaunchTemplateData", "GetLogEvents", "GetLoginProfile",
  "GetObject", "GetObjectTorrent", "GetOpenIdToken", "GetParameter", "GetParameterHistory",
  "GetParameters", "GetParametersByPath", "GetPasswordData", "GetQueryResults", "GetRecords",
  "GetRoleCredentials", "GetSecretValue", "GetSessionToken",
]);

/** Thrown if anything tries to call an AWS API that isn't read-only. */
export class ReadOnlyViolation extends Error {
  override name = "ReadOnlyViolation";
}

export function readOnlyGuard(commandName: string | undefined): void {
  const operation = (commandName ?? "").replace(/Command$/, "");
  if (!READ_ONLY_PREFIXES.some((prefix) => operation.startsWith(prefix))) {
    throw new ReadOnlyViolation(`BurnAlarm Check refuses to call non-read-only API '${operation}'`);
  }
  if (SENSITIVE_OPERATIONS.has(operation)) {
    throw new ReadOnlyViolation(`BurnAlarm Check refuses to call sensitive API '${operation}'`);
  }
}

const operationOf = new WeakMap<object, string>();

/**
 * Check every call before it is signed or sent, and remember which operation an error came from.
 * Runs first in the client's middleware stack, so no request can leave without passing it.
 */
export function installReadOnlyGuard(client: AnyClient): void {
  const guard: InitializeMiddleware<object, object> = (next, context) => async (args) => {
    readOnlyGuard(context.commandName);
    try {
      return await next(args);
    } catch (error) {
      if (typeof error === "object" && error !== null) operationOf.set(error, (context.commandName ?? "").replace(/Command$/, ""));
      throw error;
    }
  };
  (client.middlewareStack as MiddlewareStack<object, object>).add(guard, { step: "initialize", priority: "high", name: "burnalarmReadOnlyGuard" });
}

// ---- errors -------------------------------------------------------------------------

const ACCESS_DENIED = new Set([
  "AccessDenied", "AccessDeniedException", "UnauthorizedOperation", "UnauthorizedException",
  "AuthorizationError", "AuthorizationErrorException", "Forbidden",
]);
// Errors that mean "this service or region isn't available to this account", not "the scan failed".
const UNAVAILABLE = new Set([
  "AuthFailure", "UnrecognizedClientException", "InvalidClientTokenId", "OptInRequired",
  "SubscriptionRequiredException", "UnsupportedOperation", "UnknownOperationException", "InvalidAction",
]);
// The service has no endpoint in this region, so the address doesn't exist or refuses connections.
const NO_ENDPOINT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

/** An error that AWS sent back, as opposed to a network or programming error. */
export const isServiceError = (error: unknown): error is Error & { $fault: string } =>
  error instanceof Error && "$fault" in error && "$metadata" in error;

export const errorCode = (error: unknown) =>
  error instanceof Error ? error.name : typeof error;

export const isAccessDenied = (error: unknown) => isServiceError(error) && ACCESS_DENIED.has(error.name);

/** New accounts get AccessDenied, whatever their IAM policy, until someone opens Cost Explorer. */
export const isCostExplorerOff = (error: unknown) => error instanceof Error && /not enabled for cost explorer/i.test(error.message);

export function isRegionUnavailable(error: unknown): boolean {
  if (isServiceError(error)) return UNAVAILABLE.has(error.name);
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && NO_ENDPOINT.has(code);
}

export function shortError(error: unknown): string {
  if (error instanceof AllRegionsFailed) return error.message;
  const operation = typeof error === "object" && error !== null ? operationOf.get(error) : undefined;
  const on = operation ? " on " + operation : "";
  if (isServiceError(error)) return error.name + on;
  // A reply AWS sent but that couldn't be read, such as an HTML error page from a load balancer.
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
  if (status) return `${status}${on}`;
  const text = error instanceof Error ? error.message.split("\n")[0]! : String(error);
  return `${errorCode(error)}: ${text.slice(0, 160)}`;
}

/** Thrown when a call failed in every region. Its message lists the errors. */
export class AllRegionsFailed extends Error {
  override name = "AllRegionsFailed";
}

/** Thrown by a check that can't run, such as when access is denied everywhere. */
export class SkipCheck extends Error {
  override name = "SkipCheck";
}

// ---- region sweeps --------------------------------------------------------------------

export class RegionSweep<T> {
  ok = new Map<string, T>();
  denied: string[] = [];
  unavailable: string[] = [];
  errors = new Map<string, string>();

  /** Results by region, in region order. */
  entries(): [string, T][] {
    return [...this.ok].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  notes(): string[] {
    const out: string[] = [];
    if (this.denied.length) out.push(`Access denied in ${this.denied.length} region(s): ${[...this.denied].sort().join(", ")}`);
    if (this.errors.size) {
      const list = [...this.errors].sort(([a], [b]) => (a < b ? -1 : 1)).map(([r, e]) => `${r} (${e})`);
      out.push(`Errors in ${this.errors.size} region(s): ${list.join("; ")}`);
    }
    return out;
  }

  /** Skip the check if access was denied in every region, or fail it if every region failed. */
  require(what: string): void {
    if (this.ok.size) return;
    if (this.denied.length) {
      throw new SkipCheck(`Access denied in all ${this.denied.length} scanned regions (${what}). Attach iam-policy.json to scan this.`);
    }
    if (this.errors.size) {
      throw new AllRegionsFailed([...this.errors].sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, 3).map(([r, e]) => `${r}: ${e}`).join("; "));
    }
  }
}

/** Run fn on each item with at most `limit` running at once, keeping the order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

/** Every item from every page of a paginated call. */
export async function collect<P, T>(pages: AsyncIterable<P>, pick: (page: P) => T[] | undefined): Promise<T[]> {
  const items: T[] = [];
  for await (const page of pages) items.push(...(pick(page) ?? []));
  return items;
}

// ---- the scanner ------------------------------------------------------------------------

export interface Options {
  regions?: string[]; // undefined means every enabled region
  homeRegion: string;
  expectedRegions: string[];
  maxWorkers: number;
  keyAgeDays: number;
  snapshotAgeDays: number;
  only?: string[];
  skip: string[];
  redact: boolean;
  bill: boolean; // read and explain the bill (two or more $0.01 lookups)
  profile?: string;
  now?: Date;
  progress?: (done: number, total: number) => void;
  /** Lets the tests answer calls without AWS. The read-only guard still runs first. */
  onClient?: (client: AnyClient, service: Service, region: string) => void;
}

export const defaultOptions = (overrides: Partial<Options> = {}): Options => ({
  homeRegion: "us-east-1", expectedRegions: [], maxWorkers: 16, keyAgeDays: 90, snapshotAgeDays: 180, skip: [], redact: false, bill: true,
  ...overrides,
});

export class Scanner {
  readonly now: Date;
  accountId = "";
  regions: string[] = [];
  optedInRegions: string[] = [];
  regionNotes: string[] = [];
  private clients = new Map<string, AnyClient>();
  // Every client shares the first client's credentials, so they're looked up once, not once per service and region.
  private credentials?: AnyClient["config"]["credentials"];
  private memos = new Map<string, Promise<unknown>>();

  readonly options: Options;

  constructor(options: Options) {
    this.options = options;
    this.now = options.now ?? new Date();
  }

  client<S extends Service>(service: S, region = this.options.homeRegion): ClientFor<S> {
    const key = `${service} ${region}`;
    let client = this.clients.get(key);
    if (!client) {
      client = new CLIENTS[service]({
        region,
        profile: this.options.profile,
        ...(this.credentials ? { credentials: this.credentials } : {}),
        maxAttempts: 4,
        retryMode: "adaptive",
        customUserAgent: `burnalarm-check/${VERSION}`,
        requestHandler: { connectionTimeout: 5000, requestTimeout: 20_000, throwOnRequestTimeout: true },
      });
      this.credentials ??= client.config.credentials;
      installReadOnlyGuard(client);
      this.options.onClient?.(client, service, region);
      this.clients.set(key, client);
    }
    return client as ClientFor<S>;
  }

  /** Close network connections once the scan is done. */
  close(): void {
    for (const client of this.clients.values()) client.destroy();
  }

  /** Run fn once per key, however many checks ask for it. */
  memo<T>(key: string, fn: () => Promise<T>): Promise<T> {
    let promise = this.memos.get(key) as Promise<T> | undefined;
    if (!promise) {
      promise = fn();
      promise.catch(() => {}); // each caller handles the error
      this.memos.set(key, promise);
    }
    return promise;
  }

  /** Call fn in every scanned region in parallel, sorting failures into denied, unavailable and errors. */
  async sweep<T>(fn: (region: string) => Promise<T>): Promise<RegionSweep<T>> {
    const result = new RegionSweep<T>();
    let violation: unknown;
    await mapLimit(this.regions, this.options.maxWorkers, async (region) => {
      try {
        result.ok.set(region, await fn(region));
      } catch (error) {
        if (error instanceof ReadOnlyViolation) violation = error;
        else if (isAccessDenied(error)) result.denied.push(region);
        else if (isRegionUnavailable(error)) result.unavailable.push(region);
        else result.errors.set(region, shortError(error));
      }
    });
    if (violation) throw violation;
    return result;
  }

  regional<T>(key: string, fn: (region: string) => Promise<T>): Promise<RegionSweep<T>> {
    return this.memo("sweep " + key, () => this.sweep(fn));
  }

  /** A resource identifier as shown in reports: hashed with --redact, and never with control characters. */
  rid(value: string | undefined | null): string {
    if (value === undefined || value === null) return "-";
    value = value.replace(/[\x00-\x1f\x7f-\x9f]/g, "?");
    if (!this.options.redact) return value;
    const digest = createHash("sha256").update(value).digest("hex").slice(0, 6);
    return `${value.length > 6 ? value.slice(0, 4) : ""}…${digest}`;
  }
}
