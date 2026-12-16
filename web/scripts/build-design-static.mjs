import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, "..");
const DEFAULT_OUT_DIR = join(WEB_DIR, "dist-design-static", "vendor", "xenon-design");
const OWNED_ENTRIES = ["styles", "assets", "NOTICE.md", "manifest.json"];
const PIN_PATTERN = /^\s*"@xenonbrowser\/design":\s*"([^"]+)"\s*$/m;
const COMMIT_SPECIFIER = /^github:xenonbrowser\/design#([0-9a-f]{40})$/;

/**
 * The workspace's one `@xenonbrowser/design` pin, from the catalog in `pnpm-workspace.yaml` that every consumer names
 * as `catalog:`: the full source commit of a design release. A Git pin's package.json keeps the version committed in
 * the design repository, which can trail the release tag, so the commit, not that version, names the revision.
 */
export function readDesignPin(root = resolve(WEB_DIR, "..")) {
  const specifier = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8").match(PIN_PATTERN)?.[1] ?? "";
  const commit = specifier.match(COMMIT_SPECIFIER)?.[1];
  if (!commit) {
    throw new Error(
      `pnpm-workspace.yaml must pin @xenonbrowser/design to github:xenonbrowser/design#<40-character release commit>, found "${specifier}".`,
    );
  }
  return { specifier, commit };
}

function walkFiles(dir, prefix = "") {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  const out = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkFiles(join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function readExistingExportManifest(targetDir, expectedPackageName) {
  const manifestPath = join(targetDir, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.packageName === expectedPackageName &&
      parsed.files &&
      typeof parsed.files === "object"
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function cleanOwnedExport(targetDir, expectedPackageName) {
  if (!existsSync(targetDir)) return;
  const entries = readdirSync(targetDir);
  if (entries.length === 0) return;

  const existingManifest = readExistingExportManifest(targetDir, expectedPackageName);
  if (!existingManifest) {
    throw new Error(
      `Refusing to overwrite non-empty directory "${targetDir}" because it is not a previous ${expectedPackageName} static export.`,
    );
  }

  for (const rel of Object.keys(existingManifest.files)) {
    const abs = resolve(targetDir, rel);
    if (abs.startsWith(`${targetDir}${sep}`)) {
      rmSync(abs, { force: true });
    }
  }
  for (const entry of OWNED_ENTRIES) {
    rmSync(join(targetDir, entry), { recursive: true, force: true });
  }
}

/**
 * Copies the workspace-pinned `@xenonbrowser/design` stylesheets, static assets,
 * and NOTICE.md into a standalone static directory so independent builds (such as
 * the public status site in XSYNC-18) share the exact same revision without
 * requiring React, account authentication, or the Sync API at runtime.
 */
export function buildDesignStatic({ outDir = DEFAULT_OUT_DIR } = {}) {
  const require = createRequire(join(WEB_DIR, "package.json"));
  const pkgJsonPath = require.resolve("@xenonbrowser/design/package.json");
  const pkgRoot = dirname(pkgJsonPath);
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));

  const targetDir = resolve(outDir);
  cleanOwnedExport(targetDir, pkg.name);
  mkdirSync(targetDir, { recursive: true });

  cpSync(join(pkgRoot, "src", "styles"), join(targetDir, "styles"), { recursive: true });
  cpSync(join(pkgRoot, "src", "assets"), join(targetDir, "assets"), { recursive: true });
  cpSync(join(pkgRoot, "NOTICE.md"), join(targetDir, "NOTICE.md"));

  const copied = [
    ...walkFiles(join(targetDir, "styles"), "styles"),
    ...walkFiles(join(targetDir, "assets"), "assets"),
    "NOTICE.md",
  ];
  const files = {};
  for (const rel of copied) {
    const digest = createHash("sha256")
      .update(readFileSync(join(targetDir, rel)))
      .digest("hex");
    files[rel] = digest;
  }

  const manifest = {
    packageName: pkg.name,
    packageCommit: readDesignPin().commit,
    files,
  };
  writeFileSync(join(targetDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  return { outDir: targetDir, manifest };
}

function parseOutArg(argv) {
  const idx = argv.indexOf("--out");
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1];
  }
  return DEFAULT_OUT_DIR;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = parseOutArg(process.argv.slice(2));
  const result = buildDesignStatic({ outDir });
  const relOut = relative(process.cwd(), result.outDir) || result.outDir;
  console.log(
    `Exported ${result.manifest.packageName}#${result.manifest.packageCommit} static entry to ${relOut} (${Object.keys(result.manifest.files).length} files)`,
  );
}
