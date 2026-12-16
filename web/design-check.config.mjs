import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHECK_MODES, defineDesignCheckConfig, VIEWPORT_MATRIX } from "@xenonbrowser/design/check";
import { STATES } from "./status/fixtures.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineDesignCheckConfig({
  consumer: "xenonbrowser/sync",
  // The status page in each public state, built by scripts/build-status.mjs.
  targets: Object.keys(STATES).map((state) => ({
    id: `status-${state}`,
    kind: "static",
    rootDir: join(__dirname, "dist-design-check", "static-fixture", "status", state),
    entryPath: "index.html",
    profiles: ["marketing"],
    viewports: VIEWPORT_MATRIX.map((v) => v.id),
    modes: [...CHECK_MODES],
    allowRootRelative: false,
    snapshots: [],
  })),
  sourceAudit: {
    roots: [join(__dirname, "src"), join(__dirname, "public"), join(__dirname, "status")],
    allowedVendoredDirs: ["vendor/xenon-design", "dist/vendor/xenon-design"],
    allowRootRelative: false,
    exceptions: [
      {
        rule: "broken-local-asset",
        pathGlob: "index.css",
        reason:
          "Vite and Tailwind resolve bare package @import specifiers (tailwindcss, tw-animate-css, shadcn/tailwind.css, @xenonbrowser/design/styles/index.css, and sonner/dist/styles.css) at build time; compiled output is audited separately.",
        owner: "xenonbrowser/sync",
      },
    ],
  },
  visual: {
    artifactDir: join(__dirname, "dist-design-check", "design-audit"),
    requireBaseline: false,
    saveEvidence: false,
  },
});
