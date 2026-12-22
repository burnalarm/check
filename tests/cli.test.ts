import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CHECKS } from "../src/checks.ts";
import { main } from "../src/main.ts";
import { CTA_TEXT } from "../src/render.ts";
import { awsError, demoWorld, healthyWorld, type World } from "./fakes.ts";
import "./helpers.ts";

class Out {
  text = "";
  readonly isTTY: boolean;
  constructor(isTTY = false) { this.isTTY = isTTY; }
  write(chunk: string) { this.text += chunk; }
}

async function run(world: World, argv: string[], { tty = false, env = {} as NodeJS.ProcessEnv } = {}) {
  const stdout = new Out(tty), stderr = new Out(tty);
  const code = await main(argv, { stdout, stderr, env: { ...process.env, ...env }, options: world.options() });
  return { code, out: stdout.text, err: stderr.text };
}

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("a plain text run", async () => {
  const { code, out } = await run(demoWorld(), []);
  assert.equal(code, 0);
  assert.ok(out.includes("GRADE") && out.includes(CTA_TEXT));
  assert.ok(!out.includes("\x1b[")); // not a terminal, so no color
});

test("a terminal gets color and progress", async () => {
  const { code, out, err } = await run(demoWorld(), [], { tty: true });
  assert.equal(code, 0);
  assert.ok(out.includes("\x1b[") && err.includes("scanning"));
});

test("NO_COLOR is respected on a terminal", async () => {
  const { out } = await run(demoWorld(), [], { tty: true, env: { NO_COLOR: "1" } });
  assert.ok(!out.includes("\x1b["));
});

test("--format json", async () => {
  const { code, out } = await run(demoWorld(), ["--format", "json"]);
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).grade, "F");
});

test("--format markdown --no-cta", async () => {
  const { code, out } = await run(demoWorld(), ["--format", "markdown", "--no-cta"]);
  assert.ok(code === 0 && out.startsWith("## BurnAlarm Check report") && !out.includes("burnalarm.com/?s=scanner"));
});

for (const [threshold, expected] of [["F", 0], ["D", 3], ["50", 3], ["10", 0]] as const) {
  test(`--fail-under ${threshold} exits ${expected}`, async () => {
    const { code, err } = await run(demoWorld(), ["--fail-under", threshold, "--format", "json"]);
    assert.equal(code, expected);
    if (expected) assert.ok(err.includes("below --fail-under"));
  });
}

test("--fail-under passes for a healthy account", async () => {
  assert.equal((await run(healthyWorld(), ["--fail-under", "B", "--quiet"])).code, 0);
});

test("--output writes a file", async () => {
  const target = join(mkdtempSync(join(tmpdir(), "burnalarm-check-")), "report.md");
  const { code, out, err } = await run(demoWorld(), ["--format", "markdown", "--output", target]);
  assert.ok(code === 0 && out === "");
  assert.ok(readFileSync(target, "utf8").startsWith("## BurnAlarm Check report"));
  assert.ok(err.includes("Report written to"));
});

test("--list-checks", async () => {
  const { code, out } = await run(demoWorld(), ["--list-checks"]);
  assert.equal(code, 0);
  for (const c of CHECKS) assert.ok(out.includes(c.id), c.id);
});

test("--checks and --skip", async () => {
  let { out } = await run(demoWorld(), ["--format", "json", "--checks", "root.mfa,budgets.none"]);
  assert.deepEqual(JSON.parse(out).findings.map((f: { id: string }) => f.id), ["budgets.none", "root.mfa"]);
  ({ out } = await run(demoWorld(), ["--format", "json", "--skip", "root.mfa"]));
  assert.ok(!JSON.parse(out).findings.some((f: { id: string }) => f.id === "root.mfa"));
});

test("an unknown check id", async () => {
  const { code, err } = await run(demoWorld(), ["--checks", "nope.nope"]);
  assert.ok(code === 1 && err.includes("Unknown check id"));
});

test("--region-scan home and a list", async () => {
  let { out } = await run(demoWorld(), ["--format", "json", "--region-scan", "home", "--home-region", "eu-west-1"]);
  assert.deepEqual(JSON.parse(out).regions_scanned, ["eu-west-1"]);
  ({ out } = await run(demoWorld(), ["--format", "json", "--region-scan", "us-east-1,us-west-2"]));
  assert.deepEqual(JSON.parse(out).regions_scanned, ["us-east-1", "us-west-2"]);
});

test("--expected-regions", async () => {
  const { out } = await run(demoWorld(), ["--format", "json", "--expected-regions", "ap-southeast-3"]);
  assert.equal(JSON.parse(out).findings.find((f: { id: string }) => f.id === "ec2.unexpected_regions").status, "PASS");
});

test("invalid credentials exit 1 with a hint", async () => {
  const world = demoWorld().on("sts:GetCallerIdentity", awsError("InvalidClientTokenId"));
  const { code, out, err } = await run(world, []);
  assert.ok(code === 1 && err.includes("credentials") && out === "");
});

test("bad option values exit 2", async () => {
  for (const argv of [["--fail-under", "Z"], ["--format", "nope"], ["--key-age-days", "x"], ["--bogus"]]) {
    const { code, err } = await run(demoWorld(), argv);
    assert.ok(code === 2 && err.includes("error:"), argv.join(" "));
  }
});

test("--version and --help", async () => {
  let { code, out } = await run(demoWorld(), ["--version"]);
  assert.ok(code === 0 && out.includes("0.1.0"));
  ({ code, out } = await run(demoWorld(), ["--help"]));
  assert.ok(code === 0 && out.includes("--fail-under"));
});

test("the real command with no credentials explains what to do", () => {
  // A clean environment: no credentials, no config files, no instance metadata.
  const env = { PATH: process.env.PATH, HOME: mkdtempSync(join(tmpdir(), "home-")), AWS_EC2_METADATA_DISABLED: "true", AWS_REGION: "us-east-1" };
  const result = spawnSync(process.execPath, [CLI, "--quiet"], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes("CloudShell") && result.stdout === "", result.stderr);
});

test("the real command prints its help", () => {
  assert.ok(execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" }).includes("--fail-under"));
});
