import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";

const http = httpRouter();
http.route({
  path: "/fences",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const key = process.env.XENON_LEDGER_KEY;
    if (!key || !/^[\w-]{43}$/.test(key) || request.headers.get("Authorization") !== "Bearer " + key)
      return new Response(null, { status: 403 });
    try {
      await ctx.runMutation(internal.ledger.accept, await request.json());
      return new Response(null, { status: 204 });
    } catch {
      return new Response(null, { status: 400 });
    }
  }),
});
export default http;
