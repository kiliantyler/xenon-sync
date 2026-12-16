import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import schema from "../convex/schema";

// PRIVACY.md lists every record the managed service keeps. A new table must
// be described there, and a removed one taken out, in the same change.
test("the privacy policy's inventory names exactly the service's tables", () => {
  const policy = readFileSync(new URL("../../PRIVACY.md", import.meta.url), "utf8");
  const section = policy.slice(
    policy.indexOf("## What the managed service stores"),
    policy.indexOf("**Residual metadata.**"),
  );
  const listed = [...section.matchAll(/^\| ([^|]+) \|/gm)]
    .flatMap(([, cell]) => [...cell.matchAll(/`(\w+)`/g)].map(([, name]) => name))
    .sort();
  expect(listed).toEqual(Object.keys(schema.tables).sort());
});
