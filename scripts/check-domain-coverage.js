// Fails when the domain layer's line coverage drops below the brief's bar
// (> 70%). Reads the lcov report c8 already wrote for the same test run, so
// it needs no second test pass. Usage:
//   node scripts/check-domain-coverage.js [threshold]
// The threshold defaults to COVERAGE_MIN_DOMAIN or 70.
const fs = require("node:fs");
const path = require("node:path");

const threshold = Number(process.argv[2] ?? process.env.COVERAGE_MIN_DOMAIN ?? 70);
const lcovPath = path.join(__dirname, "..", "coverage", "lcov.info");

if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
    console.error(`Invalid coverage threshold: ${threshold}`);
    process.exit(2);
}
if (!fs.existsSync(lcovPath)) {
    console.error(`No coverage report at ${lcovPath} - run the tests with c8 --reporter=lcov first.`);
    process.exit(1);
}

// lcov blocks: SF:file, LF:lines found, LH:lines hit (per file).
// Paths may be absolute or relative (and use \ on Windows after a run),
// so the domain check matches on the normalized path segment.
const isDomainFile = (file) => /(^|\/)src\/domain\//.test(file);
let currentFile = null;
let linesFound = 0;
let linesHit = 0;
let domainFiles = 0;
const missed = [];

for (const line of fs.readFileSync(lcovPath, "utf8").split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
        currentFile = line.slice(3).replace(/\\/g, "/");
    } else if (line.startsWith("LF:") && currentFile && isDomainFile(currentFile)) {
        const found = Number(line.slice(3));
        linesFound += found;
        domainFiles += 1;
        if (found > 0) missed.push(currentFile.replace(/^.*src\/domain\//, ""));
    } else if (line.startsWith("LH:") && currentFile && isDomainFile(currentFile)) {
        linesHit += Number(line.slice(3));
    }
}

if (linesFound === 0) {
    console.error("No src/domain files in the coverage report - cannot check domain coverage.");
    process.exit(1);
}

const percent = (linesHit / linesFound) * 100;
console.log(
    `Domain line coverage: ${percent.toFixed(2)}% (${linesHit}/${linesFound} lines) ` +
    `across ${domainFiles} file(s) [${missed.join(", ")}]; required: > ${threshold}%`
);

if (percent <= threshold) {
    console.error(`FAIL: domain coverage must be above ${threshold}%.`);
    process.exit(1);
}
console.log("PASS: domain coverage is above the threshold.");
