import vectors from "../../web/src/vault/fixtures/protocol-v1.json";
import { convexTest } from "convex-test";
import { beforeEach, afterEach, vi } from "vitest";
import schema from "../convex/schema";

export const backend = () => convexTest(schema, import.meta.glob("../convex/**/*.ts", { exhaustive: true }));
export type Backend = ReturnType<typeof backend>;

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("XENON_")) vi.stubEnv(name, undefined);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

export function trace(name: string): {
  limit: number;
  steps: Array<{
    action: string;
    expect: unknown;
    as?: string;
    op?: string;
    abort?: boolean;
    generation?: number;
  }>;
} {
  const row = vectors.traces.find((t) => t.name === name);
  if (vectors.schema !== 1 || !row) throw Error("Missing protocol trace");
  return row;
}

export function stored(t: Backend) {
  return t.run(async ({ db }) =>
    Promise.all([
      db.system.query("_scheduled_functions").take(10),
      ...Object.keys(schema.tables).map((table) => db.query(table as keyof typeof schema.tables).take(10)),
    ]),
  );
}
