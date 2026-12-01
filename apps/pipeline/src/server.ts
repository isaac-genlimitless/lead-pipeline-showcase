// HTTP surface: inbound webhooks, onboarding pages, and the event stream for the showcase page.
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { env } from "./config";
import { leads } from "./core/leads";
import { recent, subscribe } from "./lib/events";
import { webhooks } from "./webhooks";
import { onboardingPages } from "./onboarding/routes";

export const app = new Hono();

app.get("/health", (c) => c.json({ ok: true, mode: env.MODE }));

app.route("/webhooks", webhooks);
app.route("/", onboardingPages);

// Read-only views for the showcase page. CORS is open because they expose demo data only.
app.use("/events/*", cors());
app.use("/events", cors());
app.get("/events/recent", (c) => c.json(recent(Number(c.req.query("since") ?? 0))));
app.get("/events", (c) =>
  streamSSE(c, async (stream) => {
    for (const e of recent()) await stream.writeSSE({ data: JSON.stringify(e), id: String(e.id) });
    const off = subscribe((e) => { void stream.writeSSE({ data: JSON.stringify(e), id: String(e.id) }); });
    stream.onAbort(off);
    while (!stream.aborted) await stream.sleep(15_000);
  }));

app.get("/leads", (c) => (env.MODE === "showcase" ? c.json(leads.all()) : c.json({ error: "showcase only" }, 404)));
