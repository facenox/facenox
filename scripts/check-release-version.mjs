import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const packagePath = fileURLToPath(
  new URL("../app/package.json", import.meta.url),
);
const { version } = JSON.parse(readFileSync(packagePath, "utf8"));
const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME;

if (!tag) {
  console.error("Usage: node scripts/check-release-version.mjs <tag>");
  process.exit(2);
}

const expectedTag = `v${version}`;
if (tag !== expectedTag) {
  console.error(
    `Release tag ${tag} does not match app/package.json version ${version} (expected ${expectedTag}).`,
  );
  process.exit(1);
}

console.log(`Release tag ${tag} matches app/package.json version ${version}.`);
