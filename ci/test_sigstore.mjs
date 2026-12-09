// Tests only (`ci/test_release.py`): signs release authorizations as `actions/attest` would, with
// Ekklesia's test Sigstore instance (its `tests/test-sigstore.ts`, from the Ekklesia commit the tests
// take Ekklesia's release authorization code from). Never product code, and never a real signature.
//
//   node ci/test_sigstore.mjs <ekklesia checkout>
//
// The first line it writes is `{ "trustedRoot": ... }`, the root `gh attestation verify
// --custom-trusted-root` reads, and only the tests' copy of the verifier is given it. Then each line
// read, `{ "statement": ..., "run": ... }`, is answered with `{ "bundle": ... }`, signed for that
// workflow run, all by the one instance, so every bundle verifies against that one root.

import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const [checkout] = process.argv.slice(2);
const { testSigstore } = await import(
  pathToFileURL(path.join(path.resolve(checkout), "tests/test-sigstore.ts")).href
);
const sigstore = testSigstore();
process.stdout.write(`${JSON.stringify({ trustedRoot: sigstore.trustedRoot })}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  const { statement, run, options } = JSON.parse(line);
  process.stdout.write(
    `${JSON.stringify({ bundle: sigstore.signStatement(statement, run, options ?? {}) })}\n`,
  );
}
