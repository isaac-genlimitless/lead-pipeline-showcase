// HTTP surface: inbound webhooks, onboarding pages, the assistant, and the event stream for the showcase page.
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { env, isShowcase } from "./config";
import { leads } from "./core/leads";
import { recent, subscribe, type PipelineEvent } from "./lib/events";
import { webhooks } from "./webhooks";
import { onboardingPages } from "./onboarding/routes";
import { assistantRoutes } from "./assistant/routes";

export const app = new Hono();

app.get("/health", (c) => c.json({ ok: true, mode: env.MODE }));

// Bodies are read whole before the signature check, so cap them first. The largest real one,
// a 200-turn onboarding transcript, stays well under this.
const limit = bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: "body too large" }, 413) });
app.use("/webhooks/*", limit);
app.use("/onboard/*", limit);

app.route("/webhooks", webhooks);
app.route("/", onboardingPages);
app.route("/assistant", assistantRoutes);

// Read-only views for the showcase page. The events carry names, emails and phone numbers,
// so they exist in showcase mode only, where all data is demo data and CORS can be open.
const showcaseOnly: MiddlewareHandler = async (c, next) => {
  if (!isShowcase()) return c.json({ error: "showcase only" }, 404);
  await next();
};
for (const path of ["/events", "/events/*", "/leads"]) app.use(path, showcaseOnly, cors());

app.get("/events/recent", (c) => c.json(recent(Number(c.req.query("since")) || 0)));
app.get("/events", (c) =>
  streamSSE(c, async (stream) => {
    // Subscribe before replaying the backlog so nothing emitted in between is lost, and resume
    // after Last-Event-ID so a reconnecting browser doesn't get the whole backlog twice.
    let last = Number(c.req.header("last-event-id")) || 0;
    const send = (e: PipelineEvent) => {
      if (e.id <= last) return;
      last = e.id;
      void stream.writeSSE({ data: JSON.stringify(e), id: String(e.id) });
    };
    const off = subscribe(send);
    stream.onAbort(off);
    recent(last).forEach(send);
    while (!stream.aborted) await stream.sleep(15_000);
  }));

app.get("/leads", (c) => c.json(leads.all()));
