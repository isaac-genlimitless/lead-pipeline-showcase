import { serve } from "@hono/node-server";
import { assertLiveSecrets, env } from "./config";
import { getDb } from "./db";
import { tick } from "./jobs/sequences";
import { app } from "./server";

assertLiveSecrets();
getDb();
serve({ fetch: app.fetch, port: env.PORT }, (i) => console.log(`pipeline listening on :${i.port} (${env.MODE} mode)`));
setInterval(() => { tick().catch((e) => console.error("tick failed", e)); }, 60_000);
