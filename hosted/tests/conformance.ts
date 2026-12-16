// What each trace step observed on the managed service, for the conformance
// gate (docs/testing.md, Conformance across configurations).
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import profiles from "../../conformance/profiles.json";

// Read at import: backend.ts clears every XENON_ variable around each test.
const dir = process.env.XENON_CONFORMANCE_DIR;

// The pairing traces run in vault.test.ts, every other hosted trace in conformance.test.ts.
export const pairingTraces = [
  "approval response lost at disconnect is reconciled once",
  "expired pairing cannot be approved or collected",
  "hosted rotation invalidates an uncollected approval",
];

const hosted = profiles.differences.filter((d) => d.suite === "protocol" && d.profiles.includes("hosted"));
/** Protocol traces profiles.json declares the hosted profile does not run. */
export const declaredTraces = new Set(hosted.filter((d) => !("step" in d)).map((d) => d.trace));
/** Steps of `trace` whose result profiles.json declares provider-specific. */
export const declaredSteps = (trace: string) =>
  new Set(hosted.filter((d) => "step" in d && d.trace === trace).map((d) => d.step));

/** Records steps as they run and writes them when the trace ends, passed or not. */
export function record(suite: "protocol" | "files", trace: string) {
  const observed: Record<number, unknown> = {};
  return {
    step<T>(index: number, value: T) {
      observed[index] = value;
      return value;
    },
    write() {
      if (!dir) return;
      const path = join(dir, "hosted", suite);
      mkdirSync(path, { recursive: true });
      const outcome = { schema: 1, configuration: "hosted", suite, trace, observed };
      writeFileSync(join(path, `${randomUUID()}.json`), JSON.stringify(outcome));
    },
  };
}
