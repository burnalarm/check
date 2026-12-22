// Print the README sample report from the simulated demo account. Needs no AWS access.
// Usage: node scripts/render-sample.ts [text|markdown|json] [--color]
import { renderJson, renderMarkdown, renderText } from "../src/render.ts";
import { demoWorld } from "../tests/fakes.ts";
import { runAll } from "../tests/helpers.ts";

const format = process.argv[2] ?? "text";
const report = await runAll(demoWorld());
report.durationS = 0.3; // a fixed value, so the sample only changes when the report does
process.stdout.write(format === "markdown" ? renderMarkdown(report) : format === "json" ? renderJson(report) : renderText(report, { color: process.argv.includes("--color") }));
