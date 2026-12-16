import { v } from "convex/values";
import { query } from "./_generated/server";
import { signupCapacity } from "./policy";

export const version = query({
  args: {},
  returns: v.object({
    apiVersion: v.string(),
    protocolVersion: v.number(),
    minimumSupportedProtocolVersion: v.number(),
    protocol: v.string(),
    capabilitiesVersion: v.number(),
    profile: v.string(),
    transport: v.string(),
    envelopeVersion: v.number(),
    history: v.boolean(),
    restorePoints: v.boolean(),
    sendTab: v.boolean(),
    rulesets: v.boolean(),
    registrationEnabled: v.boolean(),
  }),
  handler: async ({ db }) => ({
    apiVersion: "v1",
    protocolVersion: 1,
    minimumSupportedProtocolVersion: 1,
    protocol: "xenon-sync",
    capabilitiesVersion: 1,
    profile: "hosted",
    transport: "subscription",
    envelopeVersion: 2,
    history: false,
    restorePoints: true,
    sendTab: true,
    rulesets: true,
    registrationEnabled: typeof (await signupCapacity(db)) === "object",
  }),
});
