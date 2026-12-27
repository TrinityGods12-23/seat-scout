import { Watcher, type Env } from "./watcher.ts";

export { Watcher };

const stub = (env: Env) => env.WATCHER.get(env.WATCHER.idFromName("main"));

export default {
  // Files in public/ are served before this runs, so only /api/* and unknown paths arrive here.
  async fetch(req, env) {
    if (!new URL(req.url).pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    try {
      return await stub(env).fetch(req);
    } catch (e) {
      console.error("watcher unavailable", e);
      return Response.json({ error: "The watcher is busy. Try again in a minute." }, { status: 503 });
    }
  },
  async scheduled(_event, env) {
    await stub(env).ensureRunning();
  },
} satisfies ExportedHandler<Env>;
