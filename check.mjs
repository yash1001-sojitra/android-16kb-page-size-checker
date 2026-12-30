#!/usr/bin/env node
// Usage: node check.mjs app-release.apk [more files]. Needs Node 22.18 or higher, and no npm install.
// Exit code: 0 = no failures (there may be warnings), 1 = not ready for 16 KB pages, 2 = a file couldn't be checked.
import { openAsBlob } from "node:fs";
import { checkPageSize, librarySource, reportText } from "./src/page-size.ts";

const files = process.argv.slice(2);
if (!files.length) console.error("Usage: node check.mjs <app.apk | app.aab> [more files]");
let exitCode = files.length ? 0 : 2;

for (const file of files) {
  try {
    const report = await checkPageSize(await openAsBlob(file));
    console.log(reportText(file, report));
    const sources = new Map(report.libs.filter((lib) => lib.problems.length).map((lib) => [lib.name, librarySource(lib.name)]));
    for (const [name, source] of sources) if (source) console.log(`  ${name} usually comes from ${source}.`);
    console.log(`Checked ${report.libs.length} 64-bit libraries, skipped ${report.libs32} 32-bit.\n`);
    if (report.verdict === "fail") exitCode = Math.max(exitCode, 1);
  } catch (error) {
    console.error(`${file}: ${error instanceof Error ? error.message : error}\n`);
    exitCode = 2;
  }
}
process.exitCode = exitCode;
