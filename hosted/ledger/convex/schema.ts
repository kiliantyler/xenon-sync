import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { fenceTable } from "../../fences";

export default defineSchema({
  fences: fenceTable(),
  checkpoint: defineTable({ through: v.number() }),
});
