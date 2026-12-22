// The scanner must only ever call read-only APIs, and must refuse loudly if anything tries otherwise.
import { DeleteVolumeCommand, DescribeInstancesCommand, EC2Client, RunInstancesCommand, TerminateInstancesCommand } from "@aws-sdk/client-ec2";
import { GetSessionTokenCommand, STSClient } from "@aws-sdk/client-sts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderJson, renderMarkdown, renderText } from "../src/render.ts";
import { defaultOptions, installReadOnlyGuard, readOnlyGuard, ReadOnlyViolation, Scanner } from "../src/scanner.ts";
import { demoWorld } from "./fakes.ts";
import { runAll } from "./helpers.ts";

const READ_PREFIXES = ["Describe", "List", "Get", "Lookup"];
const credentials = { accessKeyId: "testing", secretAccessKey: "testing" };

test("every call the scanner makes is read-only", async () => {
  const world = demoWorld();
  await runAll(world);
  const operations = new Set(world.calls.map((c) => c.operation));
  assert.ok(operations.size > 20);
  for (const op of operations) assert.ok(READ_PREFIXES.some((p) => op.startsWith(p)), op);
});

test("iam-policy.json allows only reads, and covers every call the scanner makes", async () => {
  const policy = JSON.parse(readFileSync(new URL("../iam-policy.json", import.meta.url), "utf8"));
  const allowed = new Set<string>();
  for (const statement of policy.Statement) {
    assert.equal(statement.Effect, "Allow");
    for (const action of [statement.Action].flat() as string[]) {
      assert.ok([...READ_PREFIXES, "View"].some((p) => action.split(":")[1]!.startsWith(p)), action);
      allowed.add(action.toLowerCase());
    }
  }
  const world = demoWorld();
  await runAll(world);
  const prefix: Record<string, string> = { opensearch: "es", "service-quotas": "servicequotas" };
  for (const { service, operation } of world.calls) {
    if (service === "sts") continue; // GetCallerIdentity needs no permission
    const action = operation === "DescribeBudgets" ? "budgets:viewbudget" : `${prefix[service] ?? service}:${operation}`.toLowerCase();
    assert.ok(allowed.has(action), action);
  }
});

test("a real SDK client with the guard refuses writes before sending anything", async () => {
  const client = new EC2Client({ region: "us-east-1", credentials, endpoint: "http://127.0.0.1:9" }); // nothing listens on port 9
  installReadOnlyGuard(client);
  await assert.rejects(client.send(new RunInstancesCommand({ ImageId: "ami-12345678", MinCount: 1, MaxCount: 1 })), (e: Error) => e instanceof ReadOnlyViolation && /RunInstances/.test(e.message));
  await assert.rejects(client.send(new TerminateInstancesCommand({ InstanceIds: ["i-123"] })), (e: Error) => e instanceof ReadOnlyViolation && /TerminateInstances/.test(e.message));
  // A read gets past the guard and fails only because nothing is listening.
  await assert.rejects(client.send(new DescribeInstancesCommand({})), (e: Error) => !(e instanceof ReadOnlyViolation));
  client.destroy();
});

test("the guard allows reads and refuses everything else", () => {
  readOnlyGuard("DescribeInstancesCommand");
  readOnlyGuard("ListUsersCommand");
  for (const name of ["DeleteVolumeCommand", "CreateBudgetCommand", "PutBucketPolicyCommand", "StopInstancesCommand", undefined]) {
    assert.throws(() => readOnlyGuard(name), ReadOnlyViolation, String(name));
  }
});

test("the guard refuses Get calls that hand out credentials or read secrets", async () => {
  for (const name of ["GetSecretValue", "GetSessionToken", "GetParameter", "GetPasswordData", "GetObject"]) {
    assert.throws(() => readOnlyGuard(name + "Command"), /sensitive/);
  }
  const client = new STSClient({ region: "us-east-1", credentials, endpoint: "http://127.0.0.1:9" });
  installReadOnlyGuard(client);
  await assert.rejects(client.send(new GetSessionTokenCommand({})), /GetSessionToken/);
  client.destroy();
});

test("the scanner puts the guard on every client it makes", async () => {
  const sc = new Scanner(defaultOptions());
  const client = sc.client("ec2", "us-east-1");
  assert.ok(client.middlewareStack.identify().some((m) => m.startsWith("burnalarmReadOnlyGuard")));
  await assert.rejects(client.send(new DeleteVolumeCommand({ VolumeId: "vol-1" })), ReadOnlyViolation);
  sc.close();
});

test("no secrets or full IDs appear in any report", async () => {
  const report = await runAll(demoWorld());
  for (const blob of [renderText(report), renderMarkdown(report), renderJson(report)]) {
    for (const key of ["AKIAAGENTKEY0000007Q", "AKIALEGACYKEY000003Z", "AKIAALICEKEY00000001"]) assert.ok(!blob.includes(key));
    assert.ok(!blob.includes("123456789012")); // the account ID is masked by default
    assert.ok(!blob.includes("testing"));
  }
});
