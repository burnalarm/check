// The command line: parse options, scan, print the report, choose the exit code.
import { STSClient } from "@aws-sdk/client-sts";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CHECKS } from "./checks.ts";
import { parseThreshold, scan, selectChecks } from "./report.ts";
import { colorEnabled, renderJson, renderMarkdown, renderText } from "./render.ts";
import { defaultOptions, isServiceError, shortError, VERSION, type Options } from "./scanner.ts";

// 0 = scan completed, 1 = runtime error (credentials, network), 2 = bad command-line usage, 3 = score below --fail-under.
export const EXIT_OK = 0, EXIT_ERROR = 1, EXIT_USAGE = 2, EXIT_BELOW_THRESHOLD = 3;

const USAGE = `usage: burnalarm-check [options]

Explains your AWS bill in plain English, then checks what could make it jump: a 0-100 score
(higher is safer), an A-F grade, findings and fixes. Read-only: makes no changes to your account.

options:
  --region-scan all|home|R1,R2  Regions to scan: every enabled region (default), the home region only, or a list.
  --home-region R               Region for global APIs and 'home' (default: profile/env region, else us-east-1).
  --expected-regions R1,R2      Regions you use on purpose (suppresses the unexpected-region finding).
  --format text|json|markdown   Output format (default: text).
  -o, --output FILE             Write the report to FILE instead of the screen.
  --fail-under GRADE|SCORE      Exit with code 3 if the score is below this grade (A-F) or score (0-100). For CI.
  --checks ID1,ID2              Run only these check ids, without the bill.
  --skip ID1,ID2                Skip these check ids.
  --list-checks                 List all checks and exit.
  --no-bill                     Leave out the bill (saves about $0.02 in AWS lookup fees).
  --profile NAME                AWS named profile to use.
  --key-age-days N              Max access-key age before flagging (default: 90).
  --snapshot-age-days N         Snapshot age to treat as old (default: 180).
  --max-workers N               Regions scanned at once (default: 16).
  --color auto|always|never     Colorize text output (default: auto; honours NO_COLOR).
  --redact                      Hash resource IDs and names and leave out the bill (handy for public issues).
  --show-account-id             Print the full account ID (masked by default).
  --no-cta                      Hide the BurnAlarm footer.
  -q, --quiet                   No progress output.
  --version                     Show the version and exit.
  -h, --help                    Show this help and exit.

Example: npx @burnalarm/check --region-scan all --format markdown > report.md
`;

export interface Output { write(text: string): unknown; isTTY?: boolean }
export interface Io { stdout: Output; stderr: Output; env?: NodeJS.ProcessEnv; options?: Partial<Options> }

class UsageError extends Error {}

const list = (value: string | undefined) => (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);

function choice(name: string, value: string | undefined, allowed: string[]): string {
  const v = value ?? allowed[0]!;
  if (!allowed.includes(v)) throw new UsageError(`argument --${name}: invalid choice: '${v}' (choose from ${allowed.join(", ")})`);
  return v;
}

function whole(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^-?\d+$/.test(value.trim())) throw new UsageError(`argument --${name}: invalid int value: '${value}'`);
  return Number(value);
}

export function listChecksText(): string {
  const row = (id: string, severity: string, category: string, title: string) => `${id.padEnd(32)} ${severity.padEnd(9)} ${category.padEnd(22)} ${title}`;
  return [row("ID", "SEVERITY", "CATEGORY", "TITLE"), ...CHECKS.map((c) => row(c.id, c.severity, c.category, c.title))].join("\n") + "\n";
}

/** The region the AWS CLI would use: from the environment, then the profile, else us-east-1. */
async function defaultHomeRegion(env: NodeJS.ProcessEnv, profile: string | undefined): Promise<string> {
  if (env.AWS_REGION || env.AWS_DEFAULT_REGION) return (env.AWS_REGION || env.AWS_DEFAULT_REGION)!;
  const client = new STSClient({ profile });
  try {
    return (await client.config.region()) || "us-east-1";
  } catch {
    return "us-east-1";
  } finally {
    client.destroy();
  }
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv, allowPositionals: false, strict: true,
      options: {
        "region-scan": { type: "string" }, "home-region": { type: "string" }, "expected-regions": { type: "string" },
        format: { type: "string" }, output: { type: "string", short: "o" }, "fail-under": { type: "string" },
        checks: { type: "string" }, skip: { type: "string" }, "list-checks": { type: "boolean" }, profile: { type: "string" },
        "key-age-days": { type: "string" }, "snapshot-age-days": { type: "string" }, "max-workers": { type: "string" },
        color: { type: "string" }, redact: { type: "boolean" }, "show-account-id": { type: "boolean" }, "no-cta": { type: "boolean" }, "no-bill": { type: "boolean" },
        quiet: { type: "boolean", short: "q" }, version: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message.split("\n")[0] : String(error));
  }
}

export async function main(argv: string[], io: Io): Promise<number> {
  const { stdout, stderr } = io;
  const env = io.env ?? process.env;
  let args, format, color, failUnder: number | undefined, numbers;
  try {
    args = parse(argv);
    format = choice("format", args.format, ["text", "json", "markdown"]);
    color = choice("color", args.color, ["auto", "always", "never"]);
    if (args["fail-under"] !== undefined) {
      try {
        failUnder = parseThreshold(args["fail-under"]);
      } catch (error) {
        throw new UsageError(`argument --fail-under: ${(error as Error).message}`);
      }
    }
    numbers = {
      keyAgeDays: whole("key-age-days", args["key-age-days"], 90),
      snapshotAgeDays: whole("snapshot-age-days", args["snapshot-age-days"], 180),
      maxWorkers: Math.max(1, whole("max-workers", args["max-workers"], 16)),
    };
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(USAGE.split("\n\n")[0] + "\nburnalarm-check: error: " + error.message + "\n");
    return EXIT_USAGE;
  }
  if (args.help) {
    stdout.write(USAGE);
    return EXIT_OK;
  }
  if (args.version) {
    stdout.write(`burnalarm-check ${VERSION}\n`);
    return EXIT_OK;
  }
  if (args["list-checks"]) {
    stdout.write(listChecksText());
    return EXIT_OK;
  }

  const only = list(args.checks), skip = list(args.skip);
  try {
    selectChecks(only, skip);
  } catch (error) {
    stderr.write(`error: ${(error as Error).message}\n`);
    return EXIT_ERROR;
  }

  const home = args["home-region"] || (await defaultHomeRegion(env, args.profile));
  const regionScan = args["region-scan"] ?? "all";
  const regions = regionScan === "all" ? undefined : regionScan === "home" ? [home] : list(regionScan);
  const showProgress = !args.quiet && Boolean(stderr.isTTY);
  const options = defaultOptions({
    regions, homeRegion: home, expectedRegions: list(args["expected-regions"]), ...numbers,
    only: only.length ? only : undefined, skip, redact: Boolean(args.redact), bill: !args["no-bill"], profile: args.profile,
    progress: showProgress ? (done, total) => {
      stderr.write(`\r  scanning… ${done}/${total} checks`);
      if (done === total) stderr.write("\r" + " ".repeat(40) + "\r");
    } : undefined,
    ...io.options,
  });

  let report;
  try {
    report = await scan(options);
  } catch (error) {
    stderr.write(credentialsMessage(error) + "\n");
    return EXIT_ERROR;
  }

  const cta = !args["no-cta"];
  const showAccountId = Boolean(args["show-account-id"]);
  const text = format === "json" ? renderJson(report, showAccountId)
    : format === "markdown" ? renderMarkdown(report, { cta, showAccountId })
    : renderText(report, { color: colorEnabled(color, Boolean(stdout.isTTY), env) && !args.output, cta, showAccountId });
  if (args.output) {
    writeFileSync(args.output, text, "utf8");
    stderr.write(`Report written to ${args.output} (grade ${report.grade}, score ${report.score}).\n`);
  } else {
    stdout.write(text);
  }
  if (failUnder !== undefined && report.score < failUnder) {
    stderr.write(`Score ${report.score} is below --fail-under threshold ${failUnder}.\n`);
    return EXIT_BELOW_THRESHOLD;
  }
  return EXIT_OK;
}

/** Explain why the scan couldn't start: almost always missing, expired or wrong credentials. */
function credentialsMessage(error: unknown): string {
  if (isServiceError(error)) return `error: couldn't identify the account (${shortError(error)}). Are your credentials valid?`;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
  if (name === "CredentialsProviderError" && /could not load credentials from any providers/i.test(message ?? "")) {
    return "error: no AWS credentials found. Run this in AWS CloudShell, or configure credentials "
      + "(aws configure / aws sso login / --profile).";
  }
  return `error: ${message}`;
}
