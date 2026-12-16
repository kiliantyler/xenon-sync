// The readiness report against the real manifest, with synthetic evidence:
// node --test conformance/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { check } from "./readiness.mjs";

const manifest = JSON.parse(readFileSync(new URL("readiness.json", import.meta.url), "utf8"));
const revision = "0123456789abcdef0123456789abcdef01234567";
const server = { apiVersion: "v1", protocolVersion: 1, minimumSupportedProtocolVersion: 1 };

// Evidence for one revision on which everything passed.
function ready() {
  const ids = [...manifest.clientChecks, ...manifest.guideChecks];
  const configurations = [
    { id: "hosted", suites: { protocol: { a: "passed", b: "declared" }, migration: { c: "declared" } } },
    { id: "sqlite-s3", suites: { protocol: { a: "passed", b: "declared" }, migration: { c: "passed" } } },
  ];
  return {
    manifest,
    // What the gate expects, as conformance/readiness.mjs derives it from conformance/gate.mjs.
    expected: structuredClone(configurations),
    revision,
    conformance: {
      schema: 1,
      revision,
      configurations,
      errors: [],
    },
    guides: Object.keys(manifest.operatorGuides).map((guide) => ({
      schema: 1,
      guide,
      revision,
      image: `sha256:${guide}`,
      server,
      checks: ids.map((id) => ({ id, result: "passed" })),
    })),
    ci: "success",
    versions: {},
  };
}
const guide = (evidence, name) => evidence.guides.find((g) => g.guide === name);

test("evidence from one revision on which everything passed is ready", () => {
  const report = check(ready());
  assert.deepEqual(report.errors, []);
  assert.equal(report.result, "passed");
  assert.deepEqual(
    report.operatorGuides.map((g) => [g.guide, g.result]),
    [
      ["quick-start", "passed"],
      ["compose-postgres", "passed"],
    ],
  );
});

test("a missing operator guide is refused", () => {
  const evidence = ready();
  evidence.guides = evidence.guides.filter((g) => g.guide !== "compose-postgres");
  assert.deepEqual(check(evidence).errors, ["missing: the compose-postgres operator guide"]);
});

test("an operator guide that ran another revision is refused", () => {
  const evidence = ready();
  guide(evidence, "quick-start").revision = "f".repeat(40);
  assert.deepEqual(check(evidence).errors, [`the quick-start guide ran ${"f".repeat(40)}, not ${revision}`]);
});

test("a client check the scenario stopped before is refused", () => {
  const evidence = ready();
  const checks = guide(evidence, "compose-postgres").checks;
  checks.splice(
    checks.findIndex((c) => c.id === "erasure"),
    1,
  );
  assert.deepEqual(check(evidence).errors, ["missing: compose-postgres erasure"]);
});

test("a failed check is refused with its detail", () => {
  const evidence = ready();
  Object.assign(
    guide(evidence, "quick-start").checks.find((c) => c.id === "registration-closed"),
    {
      result: "failed",
      detail: "ALLOW_REGISTRATION=false left registration open",
    },
  );
  assert.deepEqual(check(evidence).errors, [
    "quick-start registration-closed failed: ALLOW_REGISTRATION=false left registration open",
  ]);
});

test("a check the manifest does not require is refused", () => {
  const evidence = ready();
  guide(evidence, "quick-start").checks.push({ id: "rulesets", result: "passed" });
  assert.deepEqual(check(evidence).errors, ["quick-start reported an unknown check rulesets"]);
});

test("a conformance report of another revision is refused", () => {
  const evidence = ready();
  evidence.conformance.revision = "f".repeat(40);
  assert.deepEqual(check(evidence).errors, [`the conformance report checked ${"f".repeat(40)}, not ${revision}`]);
});

test("a conformance configuration with a missing trace is refused", () => {
  const evidence = ready();
  evidence.conformance.configurations[1].suites.migration.c = "missing";
  assert.deepEqual(check(evidence).errors, ["conformance: sqlite-s3 did not pass"]);
});

test("CI suites that did not pass on the revision are refused", () => {
  const evidence = ready();
  evidence.ci = "failure";
  assert.deepEqual(check(evidence).errors, [
    `the CI suites ${manifest.ciSuites.join(", ")} did not pass on ${revision}: failure`,
  ]);
});

test("a configuration or a trace the conformance report leaves out is refused", () => {
  const evidence = ready();
  evidence.conformance.configurations.pop();
  delete evidence.conformance.configurations[0].suites.migration;
  assert.deepEqual(check(evidence).errors, [
    'conformance: hosted migration "c" is not in the report',
    "conformance: missing configuration sqlite-s3",
  ]);
});

test("a second result for a guide or a check cannot hide a failure", () => {
  const evidence = ready();
  const quick = guide(evidence, "quick-start");
  quick.checks.push({ id: "erasure", result: "failed" });
  evidence.guides.push({ ...guide(evidence, "compose-postgres"), checks: [] });
  const report = check(evidence);
  assert.deepEqual(report.errors, [
    "quick-start reported erasure twice",
    "2 results for the compose-postgres operator guide",
  ]);
  assert.deepEqual(
    report.operatorGuides.map((g) => g.result),
    ["failed", "failed"],
  );
});

test("a guide with no checks, or a check without an ID, is reported, not thrown", () => {
  const evidence = ready();
  delete guide(evidence, "quick-start").checks;
  guide(evidence, "compose-postgres").checks.push(null);
  const { errors } = check(evidence);
  assert.equal(errors[0], "the quick-start guide reported no checks");
  assert.ok(errors.includes("missing: quick-start erasure"));
  assert.ok(errors.includes("compose-postgres reported a check without an ID: null"));
});
