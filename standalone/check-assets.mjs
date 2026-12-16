// Loads the dashboard from the single-container image with every other host
// unreachable, and checks that its styles, fonts and images load from that
// origin. Then checks the Xenon Design manifest the image serves against the
// workspace pin and the bytes it serves. Run by standalone/check.sh:
//
//   node standalone/check-assets.mjs <origin> <screenshot directory>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [origin, shots] = process.argv.slice(2);
const root = resolve(import.meta.dirname, "..");
// The web workspace's design package, which exports its check for import only.
const manifestPath = createRequire(join(root, "web", "package.json")).resolve("@xenonbrowser/design/package.json");
const check = JSON.parse(readFileSync(manifestPath, "utf8")).exports["./check"].import;
const { launchPinnedBrowser } = await import(pathToFileURL(join(dirname(manifestPath), check)).href);

const failures = [];
const { browser, close } = await launchPinnedBrowser({ cwd: join(root, "web") });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    failures.push(`left the origin: ${route.request().url()}`);
    return route.abort("internetdisconnected");
  });
  page.on("requestfailed", (request) => failures.push(`failed: ${request.url()}`));
  // Signed out, the API answers 401; only the page's own files count here.
  page.on("response", (response) => {
    const api = new URL(response.url()).pathname.startsWith("/api/");
    if (!api && response.status() >= 400) failures.push(`${response.status()}: ${response.url()}`);
  });

  await page.goto(`${origin}/`, { waitUntil: "networkidle" });
  const state = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      stylesheets: [...document.styleSheets].map((sheet) => [sheet.href, sheet.cssRules.length]),
      fonts: [...document.fonts].filter((font) => font.status === "loaded").map((font) => font.family),
      images: [...document.images].map((image) => [image.currentSrc, image.naturalWidth]),
      background: getComputedStyle(document.body).backgroundColor,
    };
  });
  if (!state.stylesheets.some(([, rules]) => rules > 0)) failures.push("no stylesheet loaded");
  if (!state.fonts.some((family) => family.includes("Unbounded"))) failures.push("Unbounded did not load");
  for (const [src, width] of state.images) if (!width) failures.push(`image did not load: ${src}`);
  if (state.background === "rgba(0, 0, 0, 0)") failures.push("body has no themed background");
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, "sign-in.png"), fullPage: true });
  // A deep link is a client route: the dashboard answers it.
  await page.goto(`${origin}/devices`, { waitUntil: "networkidle" });
  await page.screenshot({ path: join(shots, "deep-link.png"), fullPage: true });
  console.log(JSON.stringify(state));
} finally {
  await close();
}

const manifest = await (await fetch(`${origin}/vendor/xenon-design/manifest.json`)).json();
const pin = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8").match(
  /^\s*"@xenonbrowser\/design":\s*"([^"]+)"/m,
)[1];
if (manifest.packageVersion !== pin) {
  failures.push(`design manifest ${manifest.packageVersion}, workspace pin ${pin}`);
}
for (const [file, digest] of Object.entries(manifest.files)) {
  const bytes = Buffer.from(await (await fetch(`${origin}/vendor/xenon-design/${file}`)).arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== digest) failures.push(`hash differs: ${file}`);
}

for (const failure of failures) console.error(failure);
process.exit(failures.length ? 1 : 0);
