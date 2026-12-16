// The conformance gate (docs/testing.md, Conformance across configurations):
// every configuration in profiles.json must report every step of every trace
// it runs, each matching its fixture unless a difference declares the step.
//
//   node conformance/gate.mjs <outcomes directory> [--report <file>]
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Which traces of a suite a configuration runs before declared differences.
const applies = {
  protocol: (trace, config) => !trace.profile || trace.profile === config.profile,
  files: (trace, config) => !(trace.stores ?? []).includes("separate") || config.files !== "database",
  migration: () => true,
};

const key = (...parts) => JSON.stringify(parts);

/** Checks outcomes against the manifest and fixtures. Returns the report; `errors` is empty when it passes. */
export function check({ manifest, fixtures, outcomes, revision = "unknown" }) {
  const errors = [];
  if (manifest.schema !== 1) errors.push(`unknown manifest schema ${manifest.schema}`);
  const configs = new Map(manifest.configurations.map((config) => [config.id, config]));
  const differences = manifest.differences.filter((d) => d.step === undefined);
  const steps = manifest.differences.filter((d) => d.step !== undefined);
  const declared = (config, suite, trace) =>
    differences.find((d) => d.suite === suite && (d.trace ?? trace) === trace && d.profiles.includes(config.profile));
  const declaredStep = (config, suite, trace, index) =>
    steps.some(
      (d) => d.suite === suite && d.trace === trace && d.step === index && d.profiles.includes(config.profile),
    );

  for (const suite of Object.keys(manifest.suites)) {
    if (!applies[suite]) errors.push(`suite ${suite} has no applicability rule`);
    if (fixtures[suite]?.schema !== 1) errors.push(`unknown ${suite} fixture schema ${fixtures[suite]?.schema}`);
  }
  for (const d of manifest.differences) {
    const traces = fixtures[d.suite]?.traces ?? [];
    if (d.trace !== undefined && !traces.some((t) => t.name === d.trace))
      errors.push(`difference names an unknown ${d.suite} trace: ${d.trace}`);
    if (!d.reason) errors.push(`difference without a reason: ${d.suite} ${d.trace ?? ""}`);
  }

  // Merge every record of one configuration, suite and trace by step.
  const merged = new Map();
  for (const outcome of outcomes) {
    const { configuration, suite, trace, observed } = outcome;
    if (outcome.schema !== 1) {
      errors.push(`unknown outcome schema ${outcome.schema} from ${configuration}`);
      continue;
    }
    const known = configs.has(configuration) && fixtures[suite]?.traces.some((t) => t.name === trace);
    if (!known) {
      errors.push(`unexpected outcome: ${configuration} ${suite} "${trace}"`);
      continue;
    }
    const id = key(configuration, suite, trace);
    const steps = merged.get(id) ?? new Map();
    for (const [index, value] of Object.entries(observed)) {
      if (steps.has(index) && !isDeepStrictEqual(steps.get(index), value))
        errors.push(`${configuration} ${suite} "${trace}" step ${index}: two runs observed different results`);
      steps.set(index, value);
    }
    merged.set(id, steps);
  }

  const report = {
    schema: 1,
    revision,
    fixtures: Object.fromEntries(
      Object.entries(manifest.suites).map(([suite, path]) => [
        suite,
        { path, schema: fixtures[suite]?.schema, sha256: fixtures[suite]?.sha256 },
      ]),
    ),
    differences: manifest.differences,
    configurations: [],
    errors,
  };
  // Results of declared steps, which configurations of one profile must share.
  const shared = new Map();
  for (const config of manifest.configurations) {
    const suites = {};
    const seen = [...merged.keys()].filter((id) => JSON.parse(id)[0] === config.id);
    if (!seen.length) errors.push(`missing configuration: ${config.id} reported nothing`);
    for (const suite of Object.keys(manifest.suites)) {
      const results = (suites[suite] = {});
      for (const trace of fixtures[suite]?.traces ?? []) {
        const id = key(config.id, suite, trace.name);
        const observed = merged.get(id);
        if (!applies[suite]?.(trace, config)) {
          if (observed) errors.push(`unexpected outcome: ${config.id} ${suite} "${trace.name}" does not apply`);
          continue;
        }
        if (declared(config, suite, trace.name)) {
          results[trace.name] = "declared";
          if (observed) errors.push(`${config.id} ${suite} "${trace.name}" ran but is declared as a difference`);
          continue;
        }
        if (!observed) {
          results[trace.name] = "missing";
          errors.push(`missing: ${config.id} ${suite} "${trace.name}"`);
          continue;
        }
        const failures = [];
        trace.steps.forEach((step, index) => {
          const got = observed.get(String(index));
          if (got === undefined) failures.push(`step ${index} (${step.action}) not run`);
          else if (declaredStep(config, suite, trace.name, index)) {
            const group = key(config.profile, suite, trace.name, index);
            if (!shared.has(group)) shared.set(group, { config: config.id, got });
            else if (!isDeepStrictEqual(shared.get(group).got, got))
              failures.push(
                `step ${index} (${step.action}) ${JSON.stringify(got)} differs from ${shared.get(group).config}`,
              );
          } else if (!isDeepStrictEqual(got, step.expect))
            failures.push(
              `step ${index} (${step.action}) observed ${JSON.stringify(got)}, expected ${JSON.stringify(step.expect)}`,
            );
        });
        for (const index of observed.keys())
          if (!(Number(index) < trace.steps.length)) failures.push(`step ${index} is not in the fixture`);
        results[trace.name] = failures.length ? "failed" : "passed";
        for (const failure of failures) errors.push(`${config.id} ${suite} "${trace.name}": ${failure}`);
      }
    }
    report.configurations.push({ ...config, suites });
  }
  return report;
}

function outcomesIn(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => JSON.parse(readFileSync(join(entry.parentPath, entry.name), "utf8")));
}

export function loadFixtures(manifest, base = root) {
  return Object.fromEntries(
    Object.entries(manifest.suites).map(([suite, path]) => {
      const text = readFileSync(join(base, path));
      return [suite, { ...JSON.parse(text), sha256: createHash("sha256").update(text).digest("hex") }];
    }),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, flag, out] = process.argv.slice(2);
  if (!dir || (flag && flag !== "--report") || (flag && !out)) {
    console.error("usage: node conformance/gate.mjs <outcomes directory> [--report <file>]");
    process.exit(2);
  }
  const manifest = JSON.parse(readFileSync(join(root, "conformance/profiles.json"), "utf8"));
  const report = check({
    manifest,
    fixtures: loadFixtures(manifest),
    outcomes: outcomesIn(dir),
    revision: process.env.XENON_CONFORMANCE_REVISION ?? process.env.GITHUB_SHA ?? "unknown",
  });
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  for (const config of report.configurations) {
    const counts = {};
    for (const results of Object.values(config.suites))
      for (const result of Object.values(results)) counts[result] = (counts[result] ?? 0) + 1;
    console.log(`${config.id.padEnd(20)} ${JSON.stringify(counts)}`);
  }
  for (const error of report.errors) console.error(`::error::${error}`);
  console.log(
    report.errors.length
      ? `${report.errors.length} conformance failures in ${relative(process.cwd(), dir) || "."}`
      : "Every configuration conforms",
  );
  process.exit(report.errors.length ? 1 : 0);
}
