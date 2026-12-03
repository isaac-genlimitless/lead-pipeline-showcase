import { serve } from "@hono/node-server";
import { assertLiveSecrets, env } from "./config";
import { getDb } from "./db";
import { app } from "./server";

assertLiveSecrets();
getDb();
serve({ fetch: app.fetch, port: env.PORT }, (i) => console.log(`pipeline listening on :${i.port} (${env.MODE} mode)`));
