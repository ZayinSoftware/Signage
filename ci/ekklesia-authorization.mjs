// Runs Ekklesia's release authorization code for `ci/release.py` (ADR 0016 decision 4).
//
// The statement a release authorization signs, and what it must say about the files it covers, are
// defined once, in Ekklesia's `deploy/scripts/release-authorization.mjs`. Signage never restates
// them: this file only calls that module, at the path it is given (in a release, the Ekklesia commit
// `ci/platform.env` pins, which `ci/fetch-platform.sh` fetches), and answers in JSON.
//
//   node ci/ekklesia-authorization.mjs <release-authorization.mjs> describe   < {}
//   node ci/ekklesia-authorization.mjs <release-authorization.mjs> statement  < request
//   node ci/ekklesia-authorization.mjs <release-authorization.mjs> problems   < request
//
// `describe` names the files and the predicate type. `statement` builds the statement `authorize`
// signs, with `actions/attest`'s subject checksums: `{ manifest, assets, verification, run }`, the
// manifest as base64. `problems` says what a statement does not say about these files:
// `{ statement, manifest, assets }`. A refusal is `{ "error": <code>, "problems": [...] }`, exit 1.

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [script, operation] = process.argv.slice(2);

function answer(value, code = 0) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exitCode = code;
}

try {
  if (script === undefined || !path.isAbsolute(script))
    throw Object.assign(new Error(), { code: "USAGE" });
  const ekklesia = await import(pathToFileURL(script).href);
  const request = JSON.parse(readFileSync(0, "utf8") || "{}");
  if (operation === "describe") {
    answer({
      bundleName: ekklesia.AUTHORIZATION_BUNDLE_NAME,
      manifestName: ekklesia.RELEASE_MANIFEST_NAME,
      predicateType: ekklesia.AUTHORIZATION_PREDICATE_TYPE,
    });
  } else if (operation === "statement") {
    const statement = ekklesia.authorizationStatement({
      assets: request.assets,
      manifestBytes: Buffer.from(request.manifest, "base64"),
      manifestName: ekklesia.RELEASE_MANIFEST_NAME,
      packages: [],
      run: request.run,
      verification: request.verification,
    });
    // `actions/attest`'s subject checksums: `<sha256>  <name>`, one line for each subject.
    const subjects = statement.subject
      .map((subject) => `${subject.digest.sha256}  ${subject.name}\n`)
      .join("");
    answer({ statement, subjects });
  } else if (operation === "problems") {
    const manifestBytes = Buffer.from(request.manifest, "base64");
    const problems = ekklesia.statementProblems(request.statement, {
      assets: request.assets,
      manifest: ekklesia.parseReleaseManifest(manifestBytes),
      manifestName: ekklesia.RELEASE_MANIFEST_NAME,
      manifestSha256: ekklesia.sha256(manifestBytes),
      repository: request.repository,
    });
    answer({ problems });
  } else {
    throw Object.assign(new Error(), { code: "USAGE" });
  }
} catch (error) {
  // Ekklesia's codes and problems are sanitized already; anything else is reported by code only.
  const code = typeof error?.code === "string" ? error.code : "FAILED";
  const problems = Array.isArray(error?.problems) ? error.problems : [];
  answer({ error: code, problems }, 1);
}
