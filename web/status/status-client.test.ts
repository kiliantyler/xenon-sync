// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { feedFor, NOW } from "./fixtures.ts";
import { renderPage, STALE_AFTER_MS } from "./status.ts";

it("turns an open page out of date when its feed expires", async () => {
  vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date", "setTimeout"] });
  // Only the body: happy-dom would try to fetch the head's stylesheets.
  const html = renderPage(feedFor("healthy"), new Date(NOW));
  const page = new DOMParser().parseFromString(html.slice(html.indexOf("<body")), "text/html");
  document.body.replaceWith(document.importNode(page.body, true));
  await import("./status.js");
  document.dispatchEvent(new Event("DOMContentLoaded"));
  const headline = () => document.getElementById("status-headline")?.textContent;

  expect(headline()).toBe("All systems operational");
  vi.advanceTimersByTime(STALE_AFTER_MS + 1000);
  expect(headline()).toBe("Status out of date");
  expect(document.getElementById("status-stale")?.hidden).toBe(false);
});
