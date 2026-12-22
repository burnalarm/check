import assert from "node:assert/strict";
import { test } from "node:test";
import { age, fixed, hourly, maskAccount, maskKey, number, usd, wrap } from "../src/format.ts";
import { databaseHourly, ebsMonthly, ec2Hourly, isExpensiveInstance, OPENSEARCH_MULTIPLIER, prefixedHourly, round, SAGEMAKER_MULTIPLIER, sizeUnits } from "../src/prices.ts";

const approx = (actual: number | undefined, expected: number, rel = 1e-9) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= Math.abs(expected) * rel, `${actual} is not about ${expected}`);

test("exact prices from the table", () => {
  assert.deepEqual(ec2Hourly("g5.12xlarge"), { price: 5.672, exact: true });
  assert.deepEqual(ec2Hourly("T3.MICRO"), { price: 0.0104, exact: true });
});

test("estimates from the family when the type isn't in the table", () => {
  for (const [type, expected] of [["m5.8xlarge", 0.096 * 16], ["c6g.medium", 0.085 * 0.5], ["r7i.metal-48xl", 0.126 * 48], ["u-6tb1.112xlarge", 0.25 * 224]] as const) {
    const { price, exact } = ec2Hourly(type);
    assert.equal(exact, false, type);
    approx(price, expected, 1e-3);
  }
});

test("unknown types have no price", () => {
  assert.deepEqual(ec2Hourly(""), { exact: false });
  assert.deepEqual(ec2Hourly("zz.weird"), { exact: false });
});

test("expensive instances", () => {
  for (const [type, reason] of [
    ["p5.48xlarge", "GPU/accelerator"], ["g4dn.xlarge", "GPU/accelerator"], ["trn1.2xlarge", "GPU/accelerator"], ["inf2.xlarge", "GPU/accelerator"],
    ["x2iedn.32xlarge", "high-memory/specialty"], ["u-6tb1.112xlarge", "high-memory/specialty"], ["m5.metal", "bare metal"],
    ["c5.24xlarge", "24xlarge or larger"], ["m6i.32xlarge", "24xlarge or larger"], ["c5.18xlarge", "over $3/hour"],
  ] as const) assert.equal(isExpensiveInstance(type), reason, type);
  for (const type of ["t3.micro", "m5.large", "c5.4xlarge", "r6g.2xlarge", "gp3"]) assert.equal(isExpensiveInstance(type), undefined, type);
});

test("managed service prices", () => {
  approx(prefixedHourly("r6g.large.search", "", ".search", OPENSEARCH_MULTIPLIER), 0.1008 * 1.5);
  approx(prefixedHourly("ml.g5.xlarge", "ml.", "", SAGEMAKER_MULTIPLIER), 1.006 * 1.3);
});

test("EBS monthly cost", () => {
  assert.equal(ebsMonthly("gp3", 500), 40);
  assert.equal(ebsMonthly("gp2", 100), 10);
  approx(ebsMonthly("io2", 100, 1000), 12.5 + 65);
  approx(ebsMonthly("gp3", 100, 6000, 250), 8 + 15 + 5);
  assert.equal(ebsMonthly("mystery", 10), 1);
});

test("formatting helpers", () => {
  assert.equal(usd(undefined), "n/a");
  assert.equal(usd(0.4), "<$1");
  assert.equal(usd(4140.6), "~$4,141");
  assert.equal(usd(14600, true), "≥$14,600");
  assert.equal(hourly(5.672), "$5.67/h");
  assert.equal(maskKey("AKIAIOSFODNN7EXAMPLE"), "AKIA…MPLE");
  assert.equal(maskKey("short"), "****");
  assert.equal(maskAccount("123456789012"), "1234••••9012");
  assert.equal(sizeUnits("12xlarge"), 24);
  assert.equal(sizeUnits("metal"), 48);
  assert.equal(sizeUnits("bogus"), undefined);
  assert.equal(age(0.4), "10h");
  assert.equal(age(9), "9d");
});

test("rounding matches Python, including exact ties", () => {
  // JavaScript's toFixed gives 0.80 and 1.00 here, because 0.805 and 1.005 are stored a hair below the tie.
  const cases: [number, number, string][] = [
    [0.805, 2, "0.81"], [1.005, 2, "1.00"], [0.125, 2, "0.12"], [0.375, 2, "0.38"], [2.5, 0, "2"], [3.5, 0, "4"], [-2.5, 0, "-2"],
    [72.25, 0, "72"], [1234567.891, 2, "1234567.89"], [1e-7, 2, "0.00"], [0, 2, "0.00"],
  ];
  for (const [value, digits, expected] of cases) assert.equal(fixed(value, digits), expected, `${value}`);
  assert.equal(number(4140.6), "4,141");
  assert.equal(number(1234567.891, 2), "1,234,567.89");
  assert.equal(round(76.68, 0), 77);
});

test("wrapping breaks only at spaces", () => {
  assert.equal(wrap("aaa bbb-ccc ddd", 9, "> ", "  "), "> aaa\n  bbb-ccc\n  ddd");
});

test("databases use AWS's price for their engine, not a server's", () => {
  const cases: [string, string, number][] = [
    ["db.r5.large", "neptune", 0.348], ["db.r6g.large", "neptune", 0.3287], ["db.t3.medium", "neptune", 0.098], ["db.r6g.large", "postgres", 0.225], ["db.r6g.large", "mysql", 0.215],
    ["db.r5.xlarge", "aurora-postgresql", 0.58], ["db.r5.xlarge", "docdb", 0.554], ["db.t3.medium", "mariadb", 0.068],
  ];
  for (const [type, engine, price] of cases) approx(databaseHourly(type, engine), price);
  assert.ok(databaseHourly("db.z1d.large", "oracle-ee")! > 0.3); // not in the table, so estimated
  assert.equal(databaseHourly("db.serverless", "aurora-postgresql"), undefined);
  assert.equal(databaseHourly(undefined, undefined), undefined);
});
