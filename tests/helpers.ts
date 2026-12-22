// Shared by the tests: no test may ever reach real AWS or read real AWS settings.
import { scan } from "../src/report.ts";
import { defaultOptions, type Options } from "../src/scanner.ts";
import type { World } from "./fakes.ts";

for (const name of Object.keys(process.env)) if (name.startsWith("AWS_")) delete process.env[name];
Object.assign(process.env, {
  AWS_ACCESS_KEY_ID: "testing", AWS_SECRET_ACCESS_KEY: "testing", AWS_REGION: "us-east-1",
  AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null", AWS_EC2_METADATA_DISABLED: "true",
});
delete process.env.NO_COLOR;
delete process.env.FORCE_COLOR;

export const runAll = (world: World, overrides: Partial<Options> = {}) => scan(defaultOptions(world.options(overrides)));

/** Run one check against a fake account and return its finding. */
export async function runCheck(world: World, id: string, overrides: Partial<Options> = {}) {
  const report = await runAll(world, { only: [id], ...overrides });
  if (report.findings.length !== 1) throw new Error("expected one finding");
  return report.findings[0]!;
}
