import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let failures = 0;
const check = (label, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};

const pkg = JSON.parse(read("package.json"));
const version = pkg.version;
const suiteCount = (String(pkg.scripts.test).match(/\bnode test\/[^\s&]+/g) || []).length;

check("release-meta: semver package version", /^\d+\.\d+\.\d+$/.test(version));
check("release-meta: test script runs suites", suiteCount >= 27);
check("release-meta: test script includes this suite", String(pkg.scripts.test).includes("node test/crewbus.release-meta.mjs"));

const readme = read("README.md");
check("release-meta: README title version", readme.includes(`# crewbus v${version}`));
check("release-meta: README current version", readme.includes(`currently ${version}`));
check("release-meta: README suite count", readme.includes(`all ${suiteCount} suites must pass`));

const changelog = read("CHANGELOG.md");
const releases = [...changelog.matchAll(/^## (\d+\.\d+\.\d+)\s*$/gm)].map((m) => m[1]);
check("release-meta: CHANGELOG latest release", releases[0] === version);

const docs = read("documentation.html");
check("release-meta: docs JSON-LD version", docs.includes(`"softwareVersion":"${version}"`));
check("release-meta: docs header version", docs.includes(`v${version} · package`));
check("release-meta: docs suite count", docs.includes(`runs ${suiteCount} suites`));
check("release-meta: docs live release version", docs.includes(`v${version} live release`));
check("release-meta: docs footer version", docs.includes(`v${version} tree`));

const index = read("index.html");
check("release-meta: index JSON-LD version", index.includes(`"softwareVersion":"${version}"`));
check("release-meta: index hero version", index.includes(`v${version} · one board, any harness`));
check("release-meta: index footer version", index.includes(`crewbus v${version} · local-first`));
check("release-meta: index release timeline", new RegExp(`\\['${version.replace(/\./g, "\\.")}',`).test(index));

const blogFiles = fs
  .readdirSync(path.join(ROOT, "blog"))
  .filter((f) => f.endsWith(".html"))
  .map((f) => `blog/${f}`)
  .filter((rel) => read(rel).includes("softwareVersion"));
check("release-meta: blog JSON-LD files found", blogFiles.length >= 3);
check(
  "release-meta: blog JSON-LD versions",
  blogFiles.every((rel) => read(rel).includes(`"softwareVersion":"${version}"`))
);

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nrelease-meta: all green");
