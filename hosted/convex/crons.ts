import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("expire account state", { minutes: 1 }, internal.accounts.sweep, {});
export default crons;
