// Builds the public status page into web/status/dist (docs/deployment.md,
// "Status page"): runs the checks in XENON_STATUS_CHECKS, applies
// web/status/incidents.json, and writes the page, its feed and the pinned
// design bundle. Vercel runs it on every deployment.
//
//   node scripts/build-status.mjs [--out <dir>] [--state <fixture>]
//
// --state renders a synthetic state from web/status/fixtures.ts instead,
// for the design checks.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { feedFor, NOW } from "../status/fixtures.ts";
import { deriveFeed, parseChecks, parseIncidents, renderPage, runChecks } from "../status/status.ts";
import { buildDesignStatic } from "./build-design-static.mjs";

const STATUS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "status");

export async function buildStatus({ outDir = join(STATUS_DIR, "dist"), state, env = process.env } = {}) {
  let feed, now;
  if (state) {
    feed = feedFor(state);
    now = new Date(NOW);
  } else {
    const incidents = parseIncidents(JSON.parse(readFileSync(join(STATUS_DIR, "incidents.json"), "utf8")));
    const checks = parseChecks(JSON.parse(env.XENON_STATUS_CHECKS || "[]"));
    const results = await runChecks(checks, () => new Date());
    now = new Date();
    feed = deriveFeed(results, incidents, now);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  buildDesignStatic({ outDir: join(outDir, "vendor", "xenon-design") });
  for (const file of ["status.css", "status.js"]) cpSync(join(STATUS_DIR, file), join(outDir, file));
  writeFileSync(join(outDir, "index.html"), renderPage(feed, now));
  writeFileSync(join(outDir, "status.json"), `${JSON.stringify(feed, null, 2)}\n`);
  return feed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i === -1 ? undefined : process.argv[i + 1];
  };
  const out = arg("--out");
  const feed = await buildStatus({ outDir: out && resolve(out), state: arg("--state") });
  console.log(
    `Built the status page: ${feed.components.map((c) => `${c.id} ${c.status}`).join(", ")}; ${feed.incidents.length} incident(s)`,
  );
}
