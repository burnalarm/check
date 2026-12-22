// Approximate us-east-1 on-demand Linux list prices in USD. Shown as estimates everywhere.
// A pull request that refreshes them is always welcome: update PRICES_AS_OF too.

import { fixed } from "./format.ts";

export const PRICES_AS_OF = "2026-12";
export const HOURS_PER_MONTH = 730;

/** USD per hour for common instance types. */
export const EC2_HOURLY: Record<string, number> = {
  "t3.nano": 0.0052, "t3.micro": 0.0104, "t3.small": 0.0208, "t3.medium": 0.0416, "t3.large": 0.0832,
  "t3.xlarge": 0.1664, "t3.2xlarge": 0.3328, "t4g.micro": 0.0084, "t4g.small": 0.0168, "t4g.medium": 0.0336,
  "t4g.large": 0.0672, "m5.large": 0.096, "m5.xlarge": 0.192, "m5.2xlarge": 0.384, "m5.4xlarge": 0.768,
  "m6i.large": 0.096, "m6i.xlarge": 0.192, "m6i.2xlarge": 0.384, "m7g.large": 0.0816, "m7g.xlarge": 0.1632,
  "c5.large": 0.085, "c5.xlarge": 0.17, "c5.2xlarge": 0.34, "c5.4xlarge": 0.68, "c5.9xlarge": 1.53,
  "c5.18xlarge": 3.06, "c6i.large": 0.085, "c6i.xlarge": 0.17, "c7g.large": 0.0725, "r5.large": 0.126,
  "r5.xlarge": 0.252, "r5.2xlarge": 0.504, "r6i.large": 0.126, "r6g.large": 0.1008, "r6g.xlarge": 0.2016,
  "p3.2xlarge": 3.06, "p3.8xlarge": 12.24, "p3.16xlarge": 24.48, "p3dn.24xlarge": 31.212,
  "p4d.24xlarge": 21.96, "p4de.24xlarge": 27.45, "p5.48xlarge": 55.04, "g4dn.xlarge": 0.526,
  "g4dn.2xlarge": 0.752, "g4dn.4xlarge": 1.204, "g4dn.8xlarge": 2.176, "g4dn.12xlarge": 3.912,
  "g4dn.16xlarge": 4.352, "g4dn.metal": 7.824, "g5.xlarge": 1.006, "g5.2xlarge": 1.212, "g5.4xlarge": 1.624,
  "g5.8xlarge": 2.448, "g5.12xlarge": 5.672, "g5.16xlarge": 4.096, "g5.24xlarge": 8.144, "g5.48xlarge": 16.288,
  "g6.xlarge": 0.805, "g6.2xlarge": 0.978, "g6.4xlarge": 1.323, "g6.8xlarge": 2.014, "g6.12xlarge": 4.602,
  "g6.16xlarge": 3.397, "g6.24xlarge": 6.675, "g6.48xlarge": 13.35, "g6e.xlarge": 1.861,
  "g6e.12xlarge": 10.493, "g6e.48xlarge": 30.131, "trn1.2xlarge": 1.3438, "trn1.32xlarge": 21.5,
  "inf2.xlarge": 0.7582, "inf2.8xlarge": 1.9679, "inf2.24xlarge": 6.4906, "inf2.48xlarge": 12.9813,
  "x1.32xlarge": 13.338, "x1e.32xlarge": 26.688, "x2iedn.32xlarge": 26.676,
};

/** Fallback: USD per hour per "large" unit (2 vCPUs), by family prefix. The longest matching prefix wins. */
export const FAMILY_UNIT_PRICE: Record<string, number> = {
  "p": 0.6, "g": 0.4, "gr": 0.4, "trn": 0.34, "inf": 0.38, "dl": 0.7, "f": 0.83, "vt": 0.82, "x": 0.42,
  "u-": 0.25, "u7": 0.25, "hpc": 0.1, "z": 0.19, "i": 0.16, "d": 0.35, "h": 0.23, "r": 0.126, "m": 0.096,
  "c": 0.085, "t": 0.0832, "a1": 0.051, "mac": 1.08,
};

export const SIZE_UNITS: Record<string, number> = {
  "nano": 0.0625, "micro": 0.125, "small": 0.25, "medium": 0.5, "large": 1.0, "xlarge": 2.0,
};

export const EBS_GB_MONTH: Record<string, number> = {
  "gp2": 0.1, "gp3": 0.08, "io1": 0.125, "io2": 0.125, "st1": 0.045, "sc1": 0.015, "standard": 0.05,
};
export const EBS_PIOPS_MONTH = 0.065; // io1/io2 per provisioned IOPS-month
export const GP3_IOPS_MONTH = 0.005; // per IOPS-month above 3,000
export const GP3_THROUGHPUT_MONTH = 0.04; // per MB/s-month above 125
export const SNAPSHOT_GB_MONTH = 0.05;
export const NAT_HOURLY = 0.045;
export const NAT_PER_GB = 0.045;
export const PUBLIC_IPV4_HOURLY = 0.005;
export const RDS_STORAGE_GB_MONTH = 0.115; // one copy; Multi-AZ keeps two
export const SAGEMAKER_MULTIPLIER = 1.3; // ml.* is roughly the EC2 equivalent x 1.3
export const OPENSEARCH_MULTIPLIER = 1.5; // *.search is roughly the EC2 equivalent x 1.5
export const BEDROCK_PT_MIN_HOURLY_PER_UNIT = 20; // a lower bound: many models cost far more

/** USD per hour for a "large" database in one zone, by engine and family. Other sizes cost in proportion. */
const RDS_OPEN_SOURCE = {
  "t3": 0.136, "t4g": 0.129, "m5": 0.171, "m6g": 0.152, "m6i": 0.171, "m7g": 0.168, "m7i": 0.178, "m8g": 0.168,
  "r5": 0.24, "r6g": 0.215, "r6i": 0.24, "r7g": 0.239, "r7i": 0.25, "r8g": 0.239, "x2g": 0.326,
};
const DATABASE_LARGE_HOURLY: Record<string, Record<string, number>> = {
  "mysql": RDS_OPEN_SOURCE, "mariadb": RDS_OPEN_SOURCE,
  "postgres": { ...RDS_OPEN_SOURCE, "t3": 0.145, "m5": 0.178, "m6g": 0.159, "m6i": 0.178, "r5": 0.25, "r6g": 0.225, "r6i": 0.25 },
  "aurora": { "t3": 0.164, "t4g": 0.146, "r5": 0.29, "r6g": 0.26, "r6i": 0.29, "r7g": 0.276, "r7i": 0.29, "r8g": 0.276, "x2g": 0.377 },
  "neptune": { "t3": 0.196, "t4g": 0.186, "r4": 0.348, "r5": 0.348, "r5d": 0.3977, "r6g": 0.3287, "r6i": 0.348, "r7g": 0.276, "r7i": 0.348, "r8g": 0.276, "x2g": 0.5472 },
  "docdb": { "t3": 0.156, "t4g": 0.1513, "r4": 0.277, "r5": 0.277, "r6g": 0.2632, "r8g": 0.276 },
};
/** For families and engines not listed above: roughly the EC2 equivalent times this. */
const DATABASE_MULTIPLIER: Record<string, number> = { "aurora": 2.3, "neptune": 2.7, "docdb": 2.2 };

const EXPENSIVE_FAMILY = /^(p\d|g\d|gr\d|trn\d|inf\d|dl\d|f\d|vt\d|x\d|u-|u\d|hpc\d)/i;
export const GPU_FAMILY = /^(p\d|g\d|gr\d|trn\d|inf\d|dl\d)/i;
const FAMILIES_LONGEST_FIRST = Object.keys(FAMILY_UNIT_PRICE).sort((a, b) => b.length - a.length);

/** Round to a number of decimal places, as Python's round() does. */
export const round = (value: number, digits = 2) => Number(fixed(value, digits));

/** An instance size such as "12xlarge" in large-equivalent units. */
export function sizeUnits(size: string): number | undefined {
  size = size.toLowerCase();
  if (size in SIZE_UNITS) return SIZE_UNITS[size];
  const multiple = /^(\d+)xlarge$/.exec(size);
  if (multiple) return 2 * Number(multiple[1]);
  if (size.startsWith("metal")) return 48;
  return undefined;
}

/** Approximate USD per hour for an EC2 instance type, and whether it came from the table. */
export function ec2Hourly(instanceType: string | undefined): { price?: number; exact: boolean } {
  const type = (instanceType ?? "").toLowerCase();
  if (type in EC2_HOURLY) return { price: EC2_HOURLY[type], exact: true };
  const [family = "", size = ""] = splitType(type);
  const units = sizeUnits(size);
  const prefix = FAMILIES_LONGEST_FIRST.find((p) => family.startsWith(p));
  if (units === undefined || prefix === undefined) return { exact: false };
  return { price: round(FAMILY_UNIT_PRICE[prefix]! * units, 4), exact: false };
}

/** Price managed-service types such as ml.g5.xlarge or r6g.large.search from their EC2 equivalent. */
export function prefixedHourly(instanceType: string | undefined, prefix: string, suffix: string, multiplier: number): number | undefined {
  let type = (instanceType ?? "").toLowerCase();
  if (prefix && type.startsWith(prefix)) type = type.slice(prefix.length);
  if (suffix && type.endsWith(suffix)) type = type.slice(0, -suffix.length);
  const { price } = ec2Hourly(type);
  return price === undefined ? undefined : round(price * multiplier, 4);
}

/** Approximate USD per hour for one copy of a database, or undefined if it's charged by use (serverless). */
export function databaseHourly(instanceClass: string | undefined, engine: string | undefined): number | undefined {
  const type = (instanceClass ?? "").toLowerCase().replace(/^db\./, "");
  const name = (engine ?? "").toLowerCase().replace(/^aurora.*/, "aurora");
  const [family, size] = splitType(type);
  const large = DATABASE_LARGE_HOURLY[name]?.[family], units = sizeUnits(size);
  if (large !== undefined && units !== undefined) return round(large * units, 4);
  return prefixedHourly(type, "", "", DATABASE_MULTIPLIER[name] ?? 1.9);
}

/** Why this instance type is a surprise-bill risk, or undefined if it isn't. */
export function isExpensiveInstance(instanceType: string | undefined): string | undefined {
  const type = (instanceType ?? "").toLowerCase();
  const [family = "", size = ""] = splitType(type);
  if (GPU_FAMILY.test(family)) return "GPU/accelerator";
  if (EXPENSIVE_FAMILY.test(family)) return "high-memory/specialty";
  if (size.startsWith("metal")) return "bare metal";
  const units = sizeUnits(size);
  if (units !== undefined && units >= 48) return "24xlarge or larger";
  const { price } = ec2Hourly(type);
  if (price !== undefined && price >= 3) return "over $3/hour";
  return undefined;
}

export function ebsMonthly(volumeType: string | undefined, sizeGb: number | undefined, iops?: number, throughput?: number): number {
  const type = (volumeType || "gp2").toLowerCase();
  let cost = (EBS_GB_MONTH[type] ?? 0.1) * (sizeGb || 0);
  if ((type === "io1" || type === "io2") && iops) cost += EBS_PIOPS_MONTH * iops;
  if (type === "gp3") {
    if (iops && iops > 3000) cost += GP3_IOPS_MONTH * (iops - 3000);
    if (throughput && throughput > 125) cost += GP3_THROUGHPUT_MONTH * (throughput - 125);
  }
  return round(cost, 2);
}

/** "g5.12xlarge" -> ["g5", "12xlarge"]. Like Python's partition: only the first dot splits. */
function splitType(type: string): [string, string] {
  const dot = type.indexOf(".");
  return dot < 0 ? [type, ""] : [type.slice(0, dot), type.slice(dot + 1)];
}
