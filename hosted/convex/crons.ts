import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("expire account state", { minutes: 1 }, internal.accounts.sweep, {});
crons.interval("discard expired listeners and frames", { seconds: 30 }, internal.live.sweep, {});
crons.interval("reclaim superseded snapshot layers", { minutes: 1 }, internal.sync.sweep, {});
crons.interval("expire uploads and points, and remove retired bytes", { minutes: 1 }, internal.points.sweep, {});
crons.interval("report aggregate totals", { hours: 1 }, internal.metrics.report, {});
crons.interval("copy erasure records", { hours: 6 }, internal.recovery.copyFences, {});
export default crons;
