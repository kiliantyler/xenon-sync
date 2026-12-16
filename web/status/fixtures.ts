// Synthetic status states for the tests and the design checks. Times are
// relative to the design checks' frozen clock, so each page reads the same
// in a test, in a browser and in a screenshot.
import { type CheckResult, type ComponentId, deriveFeed, type Feed, type Incident } from "./status.ts";

export const NOW = "2026-01-15T12:00:00.000Z";
const CHECKED = "2026-01-15T11:58:00.000Z";

const checks = (failing: Partial<Record<ComponentId, "all" | "some">> = {}, at = CHECKED): CheckResult[] =>
  (["sign-in", "sync", "storage", "email"] as const).flatMap((component) => [
    { component, ok: !failing[component], at },
    { component, ok: failing[component] !== "all", at },
  ]);

const syncDelay: Incident = {
  id: "2026-01-15-sync-delay",
  title: "Delayed synchronization",
  impact: "degraded",
  components: ["sync"],
  updates: [
    {
      at: "2026-01-15T11:40:00.000Z",
      state: "identified",
      message: "Changes reach other devices late. Nothing is lost, and devices catch up on their own.",
    },
    { at: "2026-01-15T11:20:00.000Z", state: "investigating", message: "We are looking into slow synchronization." },
  ],
};

const backendOutage: Incident = {
  id: "2026-01-15-account-service",
  title: "Account service unavailable",
  impact: "outage",
  components: ["sign-in", "sync", "storage", "email"],
  updates: [
    {
      at: "2026-01-15T11:50:00.000Z",
      state: "investigating",
      message: "Sign-in and synchronization fail. Your browsers keep your data and send their changes once it is back.",
    },
  ],
};

const resolvedOutage: Incident = {
  ...backendOutage,
  updates: [
    {
      at: "2026-01-15T10:30:00.000Z",
      state: "resolved",
      message: "Sign-in and synchronization work again. Devices caught up on their own.",
    },
    { at: "2026-01-15T09:55:00.000Z", state: "monitoring", message: "A fix is in place and we are watching it." },
    ...backendOutage.updates.map((update) => ({ ...update, at: "2026-01-15T09:10:00.000Z" })),
  ],
};

const olderIncident: Incident = {
  id: "2026-01-08-email-codes",
  title: "Slow sign-in codes",
  impact: "degraded",
  components: ["email"],
  updates: [
    { at: "2026-01-08T16:20:00.000Z", state: "resolved", message: "Codes arrive on time again." },
    { at: "2026-01-08T15:05:00.000Z", state: "investigating", message: "Some sign-in codes arrive late." },
  ],
};

/** Each public state: what the build's checks found and which incidents it published. */
export const STATES: Record<
  "healthy" | "partial" | "outage" | "stale" | "unknown" | "recovered",
  { checks: CheckResult[]; incidents: Incident[]; generatedAt?: string }
> = {
  healthy: { checks: checks(), incidents: [olderIncident] },
  partial: { checks: checks({ sync: "some" }), incidents: [syncDelay, olderIncident] },
  // The account service is down: every check that reaches it fails.
  outage: {
    checks: checks({ "sign-in": "all", sync: "all", storage: "all", email: "all" }),
    incidents: [backendOutage, olderIncident],
  },
  // The last build ran two hours ago and none has run since.
  stale: { checks: checks({}, "2026-01-15T10:00:00.000Z"), incidents: [], generatedAt: "2026-01-15T10:00:00.000Z" },
  // No check is configured for email.
  unknown: { checks: checks().filter((c) => c.component !== "email"), incidents: [] },
  recovered: { checks: checks(), incidents: [resolvedOutage, olderIncident] },
};

export type StateName = keyof typeof STATES;

export const feedFor = (name: StateName): Feed => {
  const { checks, incidents, generatedAt } = STATES[name];
  return deriveFeed(checks, incidents, new Date(generatedAt ?? NOW));
};
