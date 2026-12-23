// "Your bill, in plain English": read this month's costs from Cost Explorer and say what each one is.
// The explanations are the fixed list below. No AI is involved, and nothing leaves the account.
import { GetCostAndUsageCommand, type GetCostAndUsageCommandOutput } from "@aws-sdk/client-cost-explorer";
import { isAccessDenied, isCostExplorerOff, shortError, type Scanner } from "./scanner.ts";

export interface Cost { service: string; usage: string; amount: number }

export interface BillLine {
  id: string;
  name: string;
  amount: number;
  previous: number;
  explanation: string;
  explained: boolean;
  driver?: string; // AWS's name for the one charge behind most of the change since last month
  check?: string; // the check that looks for waste behind this charge
}

export interface Bill {
  start: string; // first day included
  end: string; // last day included
  fullMonth: boolean;
  total: number;
  previousTotal: number;
  currency: string;
  lines: BillLine[]; // biggest first
  credits?: Credits; // undefined if it couldn't be read
  explainedPercent: number;
  wholeOrganization: boolean;
}

/** What AWS took off this period. The total and the lines are before this. */
export interface Credits {
  amount: number; // zero or less
  kinds: string; // "credits", "refunds" or "credits and refunds"
  mainly?: string; // the one service that got nearly all of it
}

/** The bill, or the reason it couldn't be read. */
export type BillResult = { bill: Bill } | { unavailable: string };

interface Kind {
  id: string;
  service?: RegExp;
  usage?: RegExp;
  name: string;
  what: string;
  /** Separates two costs people mix up, such as having a thing and using it. */
  part?: [RegExp, string];
  check?: string;
}

const HAVING = "is just for having them, used or not";

// The first match wins, so specific charges come before whole services.
export const KINDS: Kind[] = [
  // Surcharges that are easy to miss
  { id: "extended-support", usage: /ExtendedSupport/i, name: "Old-version surcharge (Extended Support)", what: "An extra fee for running a database or Kubernetes version AWS has retired. It stops when you upgrade." },
  // Services whose own charges would otherwise match the network rules below
  { id: "cloudfront", service: /CloudFront/, name: "Website delivery (CloudFront)", what: "You pay for the data and requests it serves to visitors." },
  { id: "lightsail", service: /Lightsail/, name: "Lightsail", what: "Simple servers at a set monthly price each, charged even when they're stopped." },
  // Network
  { id: "nat", usage: /NatGateway/, name: "Network gateways (NAT gateways)", what: "They let private servers reach the internet.", part: [/NatGateway-Hours/, HAVING], check: "vpc.nat_gateways" },
  { id: "public-ip", usage: /PublicIPv4|ElasticIP/, name: "Public internet addresses (IPv4)", what: "About $3.65 a month for each address, used or not.", check: "ec2.idle_elastic_ips" },
  { id: "load-balancer", usage: /LoadBalancerUsage|LCUUsage/, name: "Load balancers", what: "They spread visitors across your servers.", part: [/LoadBalancerUsage/, HAVING] },
  { id: "vpc-endpoint", usage: /VpcEndpoint/, name: "Private links to services (VPC endpoints)", what: "They reach AWS or partner services without using the internet.", part: [/Hours/, HAVING] },
  { id: "transit-gateway", usage: /TransitGateway/, name: "Network hub (Transit Gateway)", what: "It joins networks together. You pay for each connection by the hour, plus the data through it." },
  { id: "vpn", usage: /VPN/i, name: "VPN connections", what: "You pay by the hour while each connection exists, plus data." },
  { id: "transfer-zones", usage: /DataTransfer-(Regional|xAZ)/, name: "Data moving between your own servers", what: "AWS charges when data crosses between its data centers (zones), even within one region." },
  { id: "transfer-regions", usage: /-AWS-(Out|In)-Bytes/, name: "Data moving between regions", what: "You pay for each gigabyte copied from one AWS region to another." },
  { id: "transfer-out", usage: /DataTransfer-Out/, name: "Data sent to the internet", what: "Downloads, web pages and API replies. You pay for each gigabyte that leaves AWS." },
  // Servers and disks
  { id: "disks", usage: /EBS:(Volume|directAPI|IO)|EBS:.*(IOPS|Throughput)/i, service: /EC2|Elastic Compute/, name: "Server disks (EBS)", what: "You pay for the full size of each disk, even if it's empty or its server is off.", check: "ebs.unattached_volumes" },
  { id: "snapshots", usage: /EBS:.*Snapshot/i, name: "Disk backups (EBS snapshots)", what: "Old ones keep costing money until someone deletes them.", check: "ebs.old_snapshots" },
  { id: "cpu-credits", usage: /CPUCredits/, service: /EC2|Elastic Compute/, name: "Extra processor time (CPU credits)", what: "Small \"T\" servers cost more when they stay busy. A bigger size may be cheaper." },
  { id: "servers", service: /Elastic Compute Cloud/, usage: /BoxUsage|SpotUsage|DedicatedUsage|HostUsage|HeavyUsage|HostBoxUsage|Reservation/, name: "Servers (EC2)", what: "You pay for all the time they're on, busy or not. Stopping one stops this charge, but not the one for its disk.", check: "ec2.expensive_instances" },
  // Databases
  { id: "database-backups", service: /Relational Database|Neptune|DocumentDB/, usage: /BackupUsage|SnapshotUsage/i, name: "Database backups", what: "Backups beyond the free amount. Snapshots you made stay until you delete them, even if the database is gone." },
  { id: "databases", service: /Relational Database/, name: "Databases (RDS)", what: "Most run all day, so expect this every month.", part: [/InstanceUsage|Multi-AZUsage|Multi-AZClusterUsage/, "is for keeping them running, used or not"], check: "rds.idle_instances" },
  { id: "neptune", service: /Neptune/, name: "Graph databases (Neptune)", what: "Databases built for connected data. You pay for all the time they're running, plus storage and requests.", part: [/InstanceUsage/, "is for keeping them running, used or not"] },
  { id: "documentdb", service: /DocumentDB/, name: "Databases (DocumentDB)", what: "You pay for all the time they're running, plus storage." },
  { id: "dynamodb", service: /DynamoDB/, name: "DynamoDB tables", what: "You pay for reads, writes and stored data. Tables with set capacity cost the same when quiet." },
  { id: "elasticache", service: /ElastiCache|MemoryDB/, name: "Caches (ElastiCache)", what: "Fast in-memory storage. You pay for all the time it's running, used or not." },
  { id: "opensearch", service: /OpenSearch|Elasticsearch/, name: "Search clusters (OpenSearch)", what: "You pay for all the time they're running, plus storage.", check: "opensearch.domains" },
  { id: "redshift", service: /Redshift/, name: "Data warehouse (Redshift)", what: "Clusters charge for all the time they're running. Serverless charges while queries run." },
  // Storage
  { id: "s3", service: /Simple Storage Service|Glacier/, name: "File storage (S3)", what: "You pay for what you keep and for each request.", part: [/TimedStorage/, "is for keeping the files"] },
  { id: "efs", service: /Elastic File System|FSx/, name: "Shared file storage (EFS, FSx)", what: "You pay for the files you keep there, plus any speed you've reserved." },
  { id: "backup", service: /AWS Backup/, name: "Backups (AWS Backup)", what: "You pay for the backups you keep. Shorter keep times cost less." },
  { id: "ecr", service: /Container Registry/, name: "Container image storage (ECR)", what: "Old image versions pile up unless you set them to expire." },
  // Running code
  { id: "lambda", service: /AWS Lambda/, name: "Functions (Lambda)", what: "You pay for each run and how long it takes. Capacity set aside in advance costs money even when idle." },
  { id: "fargate", service: /Elastic Container Service(?! for Kubernetes)/, name: "Containers (ECS and Fargate)", what: "You pay for the processor and memory each one asks for, all the time it runs." },
  { id: "eks", service: /Kubernetes/, name: "Kubernetes (EKS)", what: "A flat hourly fee for each cluster, about $73 a month. Its servers are charged separately." },
  { id: "app-runner", service: /App Runner/, name: "App Runner", what: "You pay for memory while an app is ready, and more while it's handling requests." },
  { id: "codebuild", service: /CodeBuild/, name: "Builds (CodeBuild)", what: "You pay for each minute a build runs." },
  // AI
  { id: "bedrock", service: /Bedrock/, name: "AI models (Bedrock)", what: "Mostly charged by how much text goes in and comes out." },
  { id: "sagemaker", service: /SageMaker/, name: "Machine learning (SageMaker)", what: "Endpoints and notebooks charge for all the time they're on, even with no traffic.", check: "sagemaker.running" },
  // Watching and security
  { id: "cloudwatch", service: /CloudWatch(?! Events)/, name: "Logs and monitoring (CloudWatch)", what: "You pay for logs coming in, plus metrics and alarms.", part: [/DataProcessing-Bytes|DataProcessingIA|VendedLog/, "is for logs coming in, so logging less would cut it"] },
  { id: "guardduty", service: /GuardDuty/, name: "Break-in detection (GuardDuty)", what: "Grows with how much activity it checks." },
  { id: "config", service: /AWS Config/, name: "Change tracking (AWS Config)", what: "You pay each time something in your account changes and is recorded." },
  { id: "cloudtrail", service: /CloudTrail/, name: "Activity log (CloudTrail)", what: "The first copy is free, so this is a second copy or extra detail." },
  { id: "security-hub", service: /Security Hub/, name: "Security checks (Security Hub)", what: "You pay for each automatic check it runs." },
  { id: "waf", service: /AWS WAF/, name: "Website firewall (WAF)", what: "A monthly fee for each rule set and rule, plus requests." },
  { id: "kms", service: /Key Management/, name: "Encryption keys (KMS)", what: "$1 a month for each key you created, plus heavy use." },
  { id: "secrets", service: /Secrets Manager/, name: "Stored passwords (Secrets Manager)", what: "About $0.40 a month for each secret." },
  // Names, messages and glue
  { id: "domains", service: /Registrar/, name: "Domain names", what: "A yearly fee, charged when a domain is registered or renewed." },
  { id: "route53", service: /Route 53/, name: "Domain settings (Route 53)", what: "About $0.50 a month for each domain, plus lookups." },
  { id: "api-gateway", service: /API Gateway/, name: "APIs (API Gateway)", what: "You pay for each request. A cache, if you turned one on, costs money by the hour." },
  { id: "email", service: /Simple Email/, name: "Sending email (SES)", what: "You pay for each email, plus extras such as your own sending address." },
  { id: "messages", service: /Simple Queue|Simple Notification|EventBridge|CloudWatch Events|Step Functions/, name: "Messages between services (SQS, SNS, EventBridge)", what: "You pay for each message or step." },
  { id: "streams", service: /Kinesis|Firehose|Managed Streaming/, name: "Data streams (Kinesis, Kafka)", what: "Capacity you've reserved costs money by the hour, used or not." },
  { id: "analytics", service: /Athena|Glue/, name: "Data queries and jobs (Athena, Glue)", what: "You pay for the data each query reads and the time each job runs." },
  { id: "cognito", service: /Cognito/, name: "User sign-in (Cognito)", what: "You pay for each person who signs in during the month." },
  { id: "amplify", service: /Amplify/, name: "Website hosting (Amplify)", what: "You pay for builds, storage and data sent to visitors." },
  // Paying AWS itself
  { id: "savings-plans", service: /Savings Plans/, name: "Savings Plans", what: "A discount deal: you agreed to pay this much whether or not you use it." },
  { id: "support", service: /AWS Support|Premium Support/, name: "AWS support plan", what: "A minimum monthly fee that can grow with your bill. You can change plans in the Support console." },
  { id: "cost-explorer", service: /Cost Explorer/, name: "Bill lookups (Cost Explorer)", what: "AWS charges $0.01 each time a tool, including this one, looks up your costs." },
];

const kindOf = (service: string, usage: string) => KINDS.find((k) => (!k.service || k.service.test(service)) && (!k.usage || k.usage.test(usage)));

// ---- which days to read -------------------------------------------------------------------

const day = (date: Date) => date.toISOString().slice(0, 10);
const utc = (year: number, month: number, date: number) => new Date(Date.UTC(year, month, date));

/**
 * This month so far against the same days last month. Yesterday and today are left out, because AWS is still
 * adding their costs. In a month's first days there's too little to say, so compare the last two full months.
 * Ends are exclusive, as Cost Explorer expects.
 */
export function periods(now: Date) {
  const [y, m, d] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  const fullDays = d - 2;
  if (fullDays < 3) {
    return { fullMonth: true, current: { Start: day(utc(y, m - 1, 1)), End: day(utc(y, m, 1)) }, previous: { Start: day(utc(y, m - 2, 1)), End: day(utc(y, m - 1, 1)) } };
  }
  const sameDay = Math.min(utc(y, m - 1, 1 + fullDays).getTime(), utc(y, m, 1).getTime()); // last month may be shorter
  return { fullMonth: false, current: { Start: day(utc(y, m, 1)), End: day(utc(y, m, 1 + fullDays)) }, previous: { Start: day(utc(y, m - 1, 1)), End: day(new Date(sameDay)) } };
}

// ---- turning costs into lines ----------------------------------------------------------------

const sum = (costs: readonly Cost[]) => costs.reduce((total, c) => total + c.amount, 0);

/** An amount as people write it: cents only when they matter. */
export function money(amount: number, currency = "USD"): string {
  const size = Math.abs(amount);
  const text = size === 0 ? "0" : size < 0.005 ? "0.00" : size < 9.995 ? size.toFixed(2) : Math.round(size).toLocaleString("en-US");
  return (amount < 0 && text !== "0.00" ? "-" : "") + (currency === "USD" ? "$" : currency + " ") + text;
}

function explain(kind: Kind, costs: readonly Cost[], amount: number, currency: string): string {
  if (!kind.part || amount <= 0) return kind.what;
  const [pattern, label] = kind.part;
  const part = sum(costs.filter((c) => pattern.test(c.usage)));
  const share = part / amount;
  if (share < 0.05 || share > 1.001) return kind.what;
  return `${kind.what} ${share > 0.97 ? "Nearly all of this" : money(part, currency) + " of this"} ${label}.`;
}

/** The one usage type behind at least half of a change, in AWS's words, so people can look it up. */
function driver(now: readonly Cost[], before: readonly Cost[]): string | undefined {
  const changes = new Map<string, number>();
  for (const c of now) changes.set(c.usage, (changes.get(c.usage) ?? 0) + c.amount);
  for (const c of before) changes.set(c.usage, (changes.get(c.usage) ?? 0) - c.amount);
  const total = sum(now) - sum(before);
  const [usage, change] = [...changes].sort((a, b) => Math.sign(total) * (b[1] - a[1]))[0] ?? [];
  return usage && change !== undefined && total && change / total >= 0.5 ? usage : undefined;
}

export function buildLines(current: readonly Cost[], previous: readonly Cost[], currency = "USD"): BillLine[] {
  const groups = new Map<string, { kind?: Kind; service: string; now: Cost[]; before: Cost[] }>();
  const add = (cost: Cost, when: "now" | "before") => {
    const kind = kindOf(cost.service, cost.usage);
    const key = kind?.id ?? "other:" + cost.service;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { kind, service: cost.service, now: [], before: [] }));
    group[when].push(cost);
  };
  for (const c of current) add(c, "now");
  for (const c of previous) add(c, "before");
  return [...groups].map(([id, { kind, service, now, before }]): BillLine => {
    const amount = sum(now);
    const biggest = [...now].sort((a, b) => b.amount - a.amount)[0]?.usage;
    return {
      id, name: kind?.name ?? service, amount, previous: sum(before), explained: Boolean(kind), driver: driver(now, before), check: kind?.check,
      explanation: kind ? explain(kind, now, amount, currency) : `We don't have a plain explanation for this yet.${biggest ? ` AWS calls the main charge "${biggest}".` : ""}`,
    };
  }).filter((line) => Math.abs(line.amount) >= 0.01 || Math.abs(line.previous) >= 0.01)
    .sort((a, b) => b.amount - a.amount || (a.id < b.id ? -1 : 1));
}

export function buildBill(current: readonly Cost[], previous: readonly Cost[], when: ReturnType<typeof periods>, currency = "USD", wholeOrganization = false, credits?: Credits): Bill {
  const lines = buildLines(current, previous, currency);
  const size = (list: BillLine[]) => list.reduce((total, l) => total + Math.abs(l.amount), 0);
  const all = size(lines);
  return {
    start: when.current.Start, end: day(new Date(Date.parse(when.current.End) - 86_400_000)), fullMonth: when.fullMonth, currency, wholeOrganization, lines, credits,
    total: sum(current), previousTotal: sum(previous), explainedPercent: all ? Math.floor((size(lines.filter((l) => l.explained)) / all) * 100 + 1e-9) : 100,
  };
}

/** Add up credits and refunds, read as costs with the record type in place of the service. */
export function buildCredits(costs: readonly Cost[]): Credits | undefined {
  const amount = sum(costs);
  if (amount > 0.005) return undefined; // a correction we can't put into words
  const has = (type: string) => costs.some((c) => c.service === type);
  const kinds = has("Credit") && has("Refund") ? "credits and refunds" : has("Refund") ? "refunds" : "credits";
  const services = new Map<string, number>();
  for (const c of costs) services.set(c.usage, (services.get(c.usage) ?? 0) + c.amount);
  const [service, size] = [...services].sort((a, b) => a[1] - b[1])[0] ?? [];
  const mainly = service && size !== undefined && size / amount >= 0.9 ? kindOf(service, "")?.name ?? service : undefined;
  return { amount, kinds, mainly };
}

// ---- putting it into words --------------------------------------------------------------------

export interface BillRow { amount: string; name: string; text: string }

/** The bill as sentences, the same for every report format. */
export interface BillText { headline: string; credits?: string; rows: BillRow[]; changed?: string; look?: string; coverage: string; notes: string[] }

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthOf = (date: string, back = 0) => MONTHS[(Number(date.slice(5, 7)) + 11 - back) % 12]!;
const MAX_ROWS = 6;

function lineChange(line: BillLine, currency: string): string {
  const diff = line.amount - line.previous;
  if (Math.abs(diff) < Math.max(1, Math.abs(line.previous) * 0.1)) return "About the same as last month.";
  return `${diff > 0 ? "Up" : "Down"} ${money(Math.abs(diff), currency)} from last month.`;
}

function whatChanged(bill: Bill): string | undefined {
  const diff = bill.total - bill.previousTotal;
  const change = (l: BillLine) => l.amount - l.previous;
  const cash = (amount: number) => money(Math.abs(amount), bill.currency);
  const way = (amount: number) => (amount > 0 ? "up" : "down");
  const named = (l: BillLine) => l.name + (l.driver ? ` (AWS calls it "${l.driver}")` : "");
  const moved = (l: BillLine) => `${named(l)} went ${way(change(l))} ${cash(change(l))}`;
  const biggest = [...bill.lines].sort((a, b) => Math.abs(change(b)) - Math.abs(change(a)));
  if (steady(bill)) {
    const top = biggest[0];
    if (!top || Math.abs(change(top)) < Math.max(5, bill.total * 0.1)) return undefined;
    const other = biggest.find((l) => change(l) * change(top) < 0 && Math.abs(change(l)) >= Math.abs(change(top)) / 4);
    return `the total barely moved, but ${moved(top)}${other ? `, and ${moved(other)}` : ""}.`;
  }
  const same = biggest.filter((l) => change(l) * diff > 0);
  const top = same[0];
  if (!top) return undefined;
  const second = same[1] && Math.abs(change(same[1])) >= Math.abs(change(top)) / 4 ? same[1] : undefined;
  // Some charges rose while others fell, so a share of the total would mislead. Say what moved, and what's left.
  if (same.reduce((total, l) => total + change(l), 0) / diff > 1.1) {
    const rest = diff - change(top) - (second ? change(second) : 0);
    return `${moved(top)}${second ? `, and ${moved(second)}` : ""}.${rest * diff < 0 ? ` Everything else went ${way(rest)} ${cash(rest)} overall.` : ""}`;
  }
  const share = change(top) / diff;
  return `${share >= 0.8 ? "almost all" : share >= 0.5 ? "most" : "the biggest part"} of the ${diff > 0 ? "increase" : "drop"} is ${named(top)}, ${way(diff)} ${cash(change(top))}.`
    + (second ? ` Next is ${named(second)}, ${way(diff)} ${cash(change(second))}.` : "");
}

function creditsText(bill: Bill): string | undefined {
  if (!bill.credits || bill.credits.amount > -0.005) return undefined;
  const { amount, kinds, mainly } = bill.credits;
  const net = bill.total + amount;
  const pay = net >= 0.005 ? `you'd pay about ${money(net, bill.currency)}` : "you'd pay nothing";
  return `AWS then took ${money(-amount, bill.currency)} off in ${kinds}${mainly ? `, nearly all for ${mainly}` : ""}. So for these days ${pay}, before tax.`;
}

const steady = (bill: Bill) => Math.abs(bill.total - bill.previousTotal) < Math.max(1, bill.previousTotal * 0.05);

export function describeBill(bill: Bill, findings: readonly { id: string; status: string; plain: string; monthlyUsd?: number }[] = []): BillText {
  const cash = (amount: number) => money(amount, bill.currency);
  const month = monthOf(bill.start), lastMonth = monthOf(bill.start, 1);
  const when = bill.fullMonth ? month : `${month} 1–${Number(bill.end.slice(8))}`;
  const diff = bill.total - bill.previousTotal;
  const compared = bill.fullMonth ? lastMonth : "the same days last month";
  let headline = `${when}: ${cash(bill.total)}. `;
  if (bill.previousTotal < 0.01) headline += `There were no charges in ${compared}.`;
  else if (steady(bill)) headline += `That's about the same as ${compared}.`;
  else headline += `That's ${cash(Math.abs(diff))} ${diff > 0 ? "more" : "less"} than ${compared}.`;

  // Big charges get a line each. Small ones share the last line.
  const charged = bill.lines.filter((l) => Math.abs(l.amount) >= 0.01);
  let shown = charged.filter((l) => l.amount >= bill.total * 0.01).slice(0, MAX_ROWS);
  if (charged.length - shown.length === 1) shown = charged;
  const rows = shown.map((l): BillRow => ({
    amount: cash(l.amount), name: l.name,
    text: bill.previousTotal < 0.01 ? l.explanation : l.previous < 0.01 ? `NEW this month. ${l.explanation}` : `${l.explanation} ${lineChange(l, bill.currency)}`,
  }));
  const rest = charged.slice(shown.length);
  if (rest.length) rows.push({ amount: cash(rest.reduce((total, l) => total + l.amount, 0)), name: "Everything else", text: `${rest.length} smaller charges.` });

  // Point at the biggest charge the scan also found a problem with, else at the biggest new one.
  const problem = (l: BillLine) => findings.find((f) => f.id === l.check && f.status === "FAIL" && f.monthlyUsd);
  const flagged = charged.filter(problem).sort((a, b) => problem(b)!.monthlyUsd! - problem(a)!.monthlyUsd!)[0];
  const fresh = bill.previousTotal < 0.01 ? undefined : shown.find((l) => l.previous < 0.01 && l.amount >= Math.max(5, bill.total * 0.05));
  const look = flagged ? `${problem(flagged)!.plain} Details are in the findings below.` : fresh ? `do you recognize this new charge? ${fresh.name}.` : undefined;

  const unexplained = charged.filter((l) => !l.explained);
  const more = unexplained.length > 3 ? ` and ${unexplained.length - 3} more` : "";
  const days = bill.fullMonth ? "The last few days may still change." : "Leaves out the last two days, which AWS is still adding up.";
  const notes = [bill.credits ? `Amounts are before tax${bill.credits.amount > -0.005 ? ". There were no credits or refunds" : ` and ${bill.credits.kinds}`}. ${days}`
    : `Amounts are before tax, credits and refunds. We couldn't check for credits. If you have some, you'll pay less than this. ${days}`];
  if (bill.wholeOrganization) notes.push("Covers every account in your organization, not just this one.");
  return {
    headline, credits: creditsText(bill), rows, changed: bill.previousTotal < 0.01 ? undefined : whatChanged(bill), look, notes,
    coverage: unexplained.length ? `We could explain ${bill.explainedPercent}% of this bill. We don't have a plain explanation yet for: ${unexplained.slice(0, 3).map((l) => l.name).join(", ")}${more}.`
      : charged.length ? "We could explain all of this bill." : "",
  };
}

// ---- reading it from AWS -----------------------------------------------------------------------

/**
 * One period's costs by service and usage type, or its credits and refunds by record type and service.
 * Each page is one $0.01 request, so stop at 5. Credits fit on one.
 */
async function costs(sc: Scanner, TimePeriod: { Start: string; End: string }, credits = false): Promise<{ costs: Cost[]; currency?: string }> {
  const out: Cost[] = [];
  let currency: string | undefined;
  let NextPageToken: string | undefined;
  for (let page = 0; page < (credits ? 1 : 5); page++) {
    const result: GetCostAndUsageCommandOutput = await sc.client("ce", "us-east-1").send(new GetCostAndUsageCommand({
      TimePeriod, Granularity: "MONTHLY", Metrics: ["UnblendedCost"], NextPageToken,
      GroupBy: (credits ? ["RECORD_TYPE", "SERVICE"] : ["SERVICE", "USAGE_TYPE"]).map((Key) => ({ Type: "DIMENSION", Key })),
      Filter: credits ? { Dimensions: { Key: "RECORD_TYPE", Values: ["Credit", "Refund"] } } : { Not: { Dimensions: { Key: "RECORD_TYPE", Values: ["Credit", "Refund", "Tax"] } } },
    }));
    for (const period of result.ResultsByTime ?? []) {
      for (const group of period.Groups ?? []) {
        const { Amount, Unit } = group.Metrics?.UnblendedCost ?? {};
        const amount = Number(Amount ?? 0);
        if (!amount) continue;
        currency ??= Unit;
        // These names go to the terminal, so drop anything that isn't printable.
        const [service = "", usage = ""] = (group.Keys ?? []).map((k) => k.replace(/[\x00-\x1f\x7f-\x9f]/g, "?"));
        out.push({ service, usage, amount });
      }
    }
    NextPageToken = result.NextPageToken;
    if (!NextPageToken) return { costs: out, currency };
  }
  throw new Error("the bill has too many different charges to read cheaply");
}

export async function readBill(sc: Scanner, wholeOrganization: () => Promise<boolean>): Promise<BillResult> {
  const when = periods(sc.now);
  try {
    const [current, previous, credits, whole] = await Promise.all([
      costs(sc, when.current), costs(sc, when.previous),
      costs(sc, when.current, true).then((c) => buildCredits(c.costs)).catch(() => undefined), // the bill is still worth showing without it
      wholeOrganization().catch(() => false),
    ]);
    return { bill: buildBill(current.costs, previous.costs, when, current.currency ?? previous.currency, whole, credits) };
  } catch (error) {
    if (isCostExplorerOff(error)) return { unavailable: "Cost Explorer isn't switched on in this account yet. Open it once in the Billing and Cost Management console, then try again a day later." };
    if (isAccessDenied(error)) {
      return { unavailable: "Your login isn't allowed to see costs. It needs ce:GetCostAndUsage (in iam-policy.json), and the account owner may also need to turn on \"IAM user and role access to Billing information\" on the Account page." };
    }
    if (error instanceof Error && error.name === "DataUnavailableException") return { unavailable: "AWS doesn't have cost data for this account yet. New accounts take about a day." };
    return { unavailable: `Something went wrong while reading it (${shortError(error)}).` };
  }
}
