import { afterEach, describe, expect, it, vi } from "vitest";
import { vercelResponse } from "../design-check/vercel";
import { feedFor, NOW, STATES, type StateName } from "./fixtures.ts";
import { deriveFeed, type Incident, parseChecks, parseIncidents, renderPage, runChecks } from "./status.ts";
import config from "./vercel.json" with { type: "json" };

const now = new Date(NOW);
const page = (name: StateName) => renderPage(feedFor(name), now);

describe("status page", () => {
  it.each([
    ["healthy", "All systems operational", ["Operational"], false],
    ["partial", "Some services are unavailable", ["Degraded"], false],
    ["outage", "Xenon Sync is unavailable", ["Outage"], false],
    ["stale", "Status out of date", ["Operational"], true],
    ["unknown", "Some services could not be checked", ["Unknown", "Not checked automatically"], false],
    ["recovered", "Services have recovered", ["Operational", "Resolved"], false],
  ] as const)("renders the %s state with words, not only color", (name, headline, labels, stale) => {
    const html = page(name);
    expect(html).toMatch(new RegExp(`<span id="status-headline"[^>]*>${headline}</span>`));
    for (const label of labels) expect(html).toContain(label);
    expect(html).toMatch(/Last refreshed <time datetime="[^"]+">\d+ \w+ \d{4}, \d\d:\d\d UTC<\/time>/);
    expect(/id="status-stale" hidden/.test(html)).toBe(!stale);
  });

  it("lists incident updates newest first and drops incidents resolved over 14 days ago", () => {
    const old: Incident = {
      id: "old",
      title: "Old",
      impact: "degraded",
      components: ["email"],
      updates: [{ at: "2025-12-31T11:00:00.000Z", state: "resolved", message: "Fixed." }],
    };
    const open: Incident = { ...old, id: "open", updates: [{ ...old.updates[0], state: "monitoring" }] };
    const feed = deriveFeed(STATES.partial.checks, [old, open, ...STATES.partial.incidents], now);
    expect(feed.incidents.map((i) => i.id)).toEqual(["2026-01-15-sync-delay", "2026-01-08-email-codes", "open"]);
    const html = renderPage(feed, now);
    expect(html.indexOf("Changes reach other devices late")).toBeLessThan(html.indexOf("We are looking into"));
  });

  it("raises a component to an open incident's impact and leaves it after resolution", () => {
    const status = (incidents: Incident[]) =>
      deriveFeed(STATES.healthy.checks, incidents, now).components.find((c) => c.id === "sync")?.status;
    expect(status(STATES.partial.incidents)).toBe("degraded");
    expect(status(STATES.recovered.incidents)).toBe("operational");
  });
});

describe("status feed", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("publishes whether each check answered, never its address, error or answer", async () => {
    const secret = "https://deployment-name.convex.cloud/api/query?token=abc";
    const checks = parseChecks([
      { component: "sign-in", url: secret, method: "POST", body: { path: "version:version" } },
      { component: "sync", url: secret },
      { component: "storage", url: secret },
    ]);
    const answers = [
      () => Promise.reject(new Error(`connect ECONNREFUSED 10.0.0.7:443 for owner@example.test at ${secret}`)),
      () => Promise.resolve(new Response('{"error":"account 0f8fad5b-d9cb-469f-a165-70867728950e"}', { status: 500 })),
      () => Promise.resolve(new Response("{}", { status: 200 })),
    ];
    vi.stubGlobal("fetch", () => answers.shift()!());
    const feed = deriveFeed(await runChecks(checks, () => now), [], now);

    expect(Object.keys(feed)).toEqual(["version", "generatedAt", "components", "incidents"]);
    for (const component of feed.components) expect(Object.keys(component)).toEqual(["id", "status", "checkedAt"]);
    expect(feed.components.map((c) => c.status)).toEqual(["outage", "outage", "operational", "unknown"]);
    const published = JSON.stringify(feed) + renderPage(feed, now);
    for (const leak of ["convex", "token", "ECONNREFUSED", "10.0.0.7", "owner@", "0f8fad5b"])
      expect(published).not.toContain(leak);
  });

  it.each([
    ["an email address", "Mail owner@example.test for help."],
    ["an identifier", "Account 0f8fad5b-d9cb-469f-a165-70867728950e is affected."],
    ["a network address", "Node 10.0.0.7 restarted."],
    ["a link", "See https://dashboard.convex.dev for details."],
    ["a key or token", "Retried with fixture0123456789abcdefghijkl."],
  ])("refuses an incident update containing %s", (what, message) => {
    const incident = {
      id: "x",
      title: "Slow sync",
      impact: "degraded",
      components: ["sync"],
      updates: [{ at: "2026-01-15T11:00:00Z", state: "investigating", message }],
    };
    expect(() => parseIncidents([incident])).toThrow(`must not contain ${what}`);
  });

  it("refuses unknown fields, components and plain-HTTP checks", () => {
    const incident = { id: "x", title: "T", impact: "degraded", components: ["sync"], updates: [] };
    expect(() => parseIncidents([{ ...incident, customer: "a" }])).toThrow("unexpected customer");
    expect(() => parseIncidents([{ ...incident, components: ["database"] }])).toThrow("components");
    expect(() => parseChecks([{ component: "sync", url: "http://example.test/" }])).toThrow("https://");
  });
});

describe("Vercel configuration of the status page", () => {
  const built = new Set(["/index.html", "/status.json", "/status.js"]);
  const respond = (path: string) => vercelResponse(path, (file) => built.has(file), config);

  it("serves the page at the root and answers anything else missing with 404", () => {
    expect(respond("/").file).toBe("/index.html");
    expect(respond("/account").file).toBeNull();
  });

  it("allows only its own files: no analytics, no third-party script and no network reads", () => {
    const csp = respond("/").headers["content-security-policy"];
    expect(csp.match(/(?:https?:|\*|data:|'unsafe)/)).toBeNull();
    expect(csp).toContain("connect-src 'none'");
  });
});
