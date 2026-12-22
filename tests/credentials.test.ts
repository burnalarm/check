// Credentials come from wherever the AWS SDK finds them (CloudShell, a profile, SSO, environment) and are looked up once.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { defaultOptions, Scanner } from "../src/scanner.ts";
import "./helpers.ts";

test("CloudShell-style credentials are fetched once and shared by every client", async (t) => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.headers.authorization !== "token-1") return void res.writeHead(401).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      AccessKeyId: "ASIATEST", SecretAccessKey: "secret", Token: "session", Expiration: new Date(Date.now() + 3600e3).toISOString() }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = `http://127.0.0.1:${(server.address() as AddressInfo).port}/creds`;
  process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN = "token-1";

  const sc = new Scanner(defaultOptions());
  t.after(() => sc.close());
  for (const client of [sc.client("ec2", "us-east-1"), sc.client("iam"), sc.client("rds", "eu-west-1")]) {
    const credentials = await client.config.credentials();
    assert.equal(credentials.accessKeyId, "ASIATEST");
  }
  assert.equal(requests, 1);
});
