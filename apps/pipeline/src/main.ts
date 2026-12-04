import { serve } from "@hono/node-server";
import { assertLiveSecrets, env } from "./config";
import { getDb } from "./db";
import { app } from "./server";
import { startAssistant } from "./assistant";

assertLiveSecrets();
getDb();
startAssistant();
serve({ fetch: app.fetch, port: env.PORT }, (i) => console.log(`pipeline listening on :${i.port} (${env.MODE} mode)`));
