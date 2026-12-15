import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHECK_MODES, defineDesignCheckConfig, VIEWPORT_MATRIX } from "@xenonbrowser/design/check";

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineDesignCheckConfig({
  consumer: "xenonbrowser/sync",
  targets: [
    {
      id: "status-static-entry",
      kind: "static",
      rootDir: join(__dirname, "dist-design-check", "static-fixture"),
      entryPath: "status/index.html",
      profiles: ["marketing"],
      viewports: VIEWPORT_MATRIX.map((v) => v.id),
      modes: [...CHECK_MODES],
      allowRootRelative: false,
      snapshots: [],
    },
  ],
  sourceAudit: {
    roots: [join(__dirname, "src"), join(__dirname, "public")],
    allowedVendoredDirs: ["vendor/xenon-design"],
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
