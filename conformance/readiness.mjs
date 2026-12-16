// The readiness report (docs/readiness.md): one revision's evidence that the
// managed and self-hosted services and the sites are ready for hosted
// provisioning (XSYNC-19). It fails on a missing, failed or mismatched result:
// the conformance gate's seven configurations, both operator guides with the
// two-client scenario, and the CI suites that ran on the same revision.
//
//   node conformance/readiness.mjs --revision <sha> --conformance <report> \
//     --operators <evidence directory> --ci <success|failure|...> [--report <file>]
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { check as gate, loadFixtures } from "./gate.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Checks the evidence against the manifest. Returns the report; `errors` is empty when it passes. */
export function check({ manifest, expected, revision, conformance, guides, ci, versions }) {
  const errors = [];
  if (manifest.schema !== 1) errors.push(`unknown readiness manifest schema ${manifest.schema}`);
  if (!/^[0-9a-f]{40}$/.test(revision ?? "")) errors.push(`revision ${revision} is not a full commit SHA`);

  if (!conformance) errors.push("missing: the conformance report");
  else {
    if (conformance.schema !== 1) errors.push(`unknown conformance report schema ${conformance.schema}`);
    if (conformance.revision !== revision)
      errors.push(`the conformance report checked ${conformance.revision}, not ${revision}`);
    for (const error of conformance.errors ?? []) errors.push(`conformance: ${error}`);
    if (!conformance.configurations?.length) errors.push("conformance: no configuration reported");
  }
  const reported = conformance?.configurations ?? [];
  // Every configuration, suite and trace the gate expects must be in the report, whatever its result.
  if (conformance)
    for (const want of expected) {
      const got = reported.find((config) => config.id === want.id);
      if (!got) {
        errors.push(`conformance: missing configuration ${want.id}`);
        continue;
      }
      for (const [suite, traces] of Object.entries(want.suites))
        for (const trace of Object.keys(traces))
          if (!(trace in (got.suites?.[suite] ?? {})))
            errors.push(`conformance: ${want.id} ${suite} "${trace}" is not in the report`);
    }
  const configurations = reported.map((config) => {
    const results = Object.values(config.suites ?? {}).flatMap(Object.values);
    const passed = results.length > 0 && results.every((result) => result === "passed" || result === "declared");
    if (!passed) errors.push(`conformance: ${config.id} did not pass`);
    return { id: config.id, result: passed ? "passed" : "failed" };
  });

  const required = [...manifest.clientChecks, ...manifest.guideChecks];
  const operatorGuides = Object.keys(manifest.operatorGuides).map((guide) => {
    const found = guides.filter((g) => g.guide === guide);
    if (found.length !== 1) {
      errors.push(
        found.length
          ? `${found.length} results for the ${guide} operator guide`
          : `missing: the ${guide} operator guide`,
      );
      return { guide, result: found.length ? "failed" : "missing" };
    }
    const [evidence] = found;
    const before = errors.length;
    if (evidence.schema !== 1) errors.push(`unknown ${guide} evidence schema ${evidence.schema}`);
    if (evidence.revision !== revision) errors.push(`the ${guide} guide ran ${evidence.revision}, not ${revision}`);
    if (!Array.isArray(evidence.checks)) errors.push(`the ${guide} guide reported no checks`);
    const results = new Map();
    for (const c of Array.isArray(evidence.checks) ? evidence.checks : []) {
      if (typeof c?.id !== "string") errors.push(`${guide} reported a check without an ID: ${JSON.stringify(c)}`);
      else if (results.has(c.id)) errors.push(`${guide} reported ${c.id} twice`);
      else results.set(c?.id, c);
    }
    for (const id of required) {
      const result = results.get(id);
      if (!result) errors.push(`missing: ${guide} ${id}`);
      else if (result.result !== "passed")
        errors.push(`${guide} ${id} failed${result.detail ? `: ${result.detail}` : ""}`);
    }
    for (const id of results.keys())
      if (!required.includes(id)) errors.push(`${guide} reported an unknown check ${id}`);
    const passed = errors.length === before;
    return { guide, image: evidence.image, server: evidence.server, result: passed ? "passed" : "failed" };
  });
  for (const evidence of guides)
    if (!(evidence.guide in manifest.operatorGuides)) errors.push(`unknown operator guide ${evidence.guide}`);
  const servers = new Set(operatorGuides.filter((g) => g.server).map((g) => JSON.stringify(g.server)));
  if (servers.size > 1)
    errors.push(`the operator guides report different protocol versions: ${[...servers].join(", ")}`);

  if (!versions) errors.push(`no migrations or design pin found at ${revision}`);
  if (ci !== "success") errors.push(`the CI suites ${manifest.ciSuites.join(", ")} did not pass on ${revision}: ${ci}`);

  return {
    schema: 1,
    revision,
    result: errors.length ? "failed" : "passed",
    versions: { ...versions, protocol: operatorGuides.find((g) => g.server)?.server ?? null },
    fixtures: conformance?.fixtures ?? null,
    configurations,
    operatorGuides,
    ci: { suites: manifest.ciSuites, result: ci ?? "missing" },
    website: manifest.website,
    // Disposable environments only: the deployed service and sites are verified separately.
    hostedVerification: { ticket: manifest.hostedVerification, result: "not covered" },
    errors,
  };
}

/** Schema identities at a revision: its latest migrations and its design pin. */
export function versionsAt(revision, base = root) {
  const git = (...args) => execFileSync("git", ["-C", base, ...args], { encoding: "utf8" });
  const latest = (dir) =>
    git("ls-tree", "--name-only", `${revision}:${dir}`)
      .split("\n")
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .at(-1) ?? null;
  const pin = git("show", `${revision}:pnpm-workspace.yaml`).match(/"@xenonbrowser\/design":\s*"([^"]+)"/);
  return {
    postgresMigration: latest("server/migrations"),
    sqliteMigration: latest("server/sqlite-migrations"),
    design: pin?.[1] ?? null,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      revision: { type: "string" },
      conformance: { type: "string" },
      operators: { type: "string" },
      ci: { type: "string" },
      report: { type: "string" },
    },
  });
  if (!values.revision || !values.conformance || !values.operators || !values.ci) {
    console.error(
      "usage: node conformance/readiness.mjs --revision <sha> --conformance <report> --operators <dir> --ci <result> [--report <file>]",
    );
    process.exit(2);
  }
  const read = (file) => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  let files = [];
  try {
    files = readdirSync(values.operators).filter((f) => f.endsWith(".json"));
  } catch {}
  const report = check({
    manifest: JSON.parse(readFileSync(join(root, "conformance/readiness.json"), "utf8")),
    expected: (() => {
      // The gate with no outcomes lists every trace each configuration must report.
      const profiles = JSON.parse(readFileSync(join(root, "conformance/profiles.json"), "utf8"));
      return gate({ manifest: profiles, fixtures: loadFixtures(profiles), outcomes: [] }).configurations;
    })(),
    revision: values.revision,
    conformance: read(values.conformance),
    guides: files.map((f) => read(join(values.operators, f))).filter(Boolean),
    ci: values.ci,
    versions: (() => {
      try {
        return versionsAt(values.revision);
      } catch {
        return null;
      }
    })(),
  });
  if (values.report) writeFileSync(values.report, JSON.stringify(report, null, 2) + "\n");
  for (const config of report.configurations) console.log(`${config.id.padEnd(20)} ${config.result}`);
  for (const guide of report.operatorGuides) console.log(`${guide.guide.padEnd(20)} ${guide.result}`);
  console.log(`${"ci".padEnd(20)} ${report.ci.result}`);
  for (const error of report.errors) console.error(`::error::${error}`);
  console.log(report.errors.length ? `${report.errors.length} readiness failures` : `Ready: ${report.revision}`);
  process.exit(report.errors.length ? 1 : 0);
}
