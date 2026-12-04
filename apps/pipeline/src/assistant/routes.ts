// HTTP surface for the assistant. Its answers carry names, emails and phone numbers, so in live mode
// every route needs ASSISTANT_TOKEN as a bearer token, and without one set the routes don't exist.
// In showcase mode all data is demo data and the routes are open.
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import { env, isShowcase } from "../config";
import { chat, review } from "./agent";
import { snapshot } from "./metrics";
import { insights, refreshRules } from "./store";

const digest = (s: string) => createHash("sha256").update(s).digest();

const guard: MiddlewareHandler = async (c, next) => {
  if (isShowcase()) return next();
  if (!env.ASSISTANT_TOKEN) return c.json({ error: "not found" }, 404);
  const given = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  // Compare digests so the check takes the same time whatever the token's length.
  if (!timingSafeEqual(digest(given), digest(env.ASSISTANT_TOKEN))) return c.json({ error: "unauthorized" }, 401);
  return next();
};

// Each question can cost an API call or several, so cap how fast they come in.
const WINDOW_MS = 60_000, MAX_PER_WINDOW = 20;
let window = { start: 0, count: 0 };
const rateLimit: MiddlewareHandler = async (c, next) => {
  const t = Date.now();
  if (t - window.start > WINDOW_MS) window = { start: t, count: 0 };
  if (++window.count > MAX_PER_WINDOW) return c.json({ error: "too many requests; try again in a minute" }, 429);
  return next();
};
export const resetRateLimit = () => { window = { start: 0, count: 0 }; };

const ChatBody = z.object({
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(8000) })).min(1).max(40),
}).refine((b) => b.messages.at(-1)!.role === "user", { message: "the last message must be the user's question" });

export const assistantRoutes = new Hono();
// The bearer token is the credential, not a cookie, so allowing any origin is safe here.
assistantRoutes.use("*", cors({ origin: "*", allowHeaders: ["authorization", "content-type"] }), guard);
assistantRoutes.use("*", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "body too large" }, 413) }));

/** Everything the team should know right now: the numbers and the open insights. */
assistantRoutes.get("/briefing", async (c) => {
  await refreshRules("briefing"); // time-based problems (stuck leads) are re-checked when someone looks
  return c.json({ snapshot: snapshot(), insights: insights.open(), ai: !!env.ANTHROPIC_API_KEY });
});

assistantRoutes.post("/chat", rateLimit, async (c) => {
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ error: "body is not JSON" }, 400); }
  const parsed = ChatBody.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.issues[0].message }, 400);
  return c.json(await chat(parsed.data.messages));
});

/** Ask Claude to look across the whole pipeline now. */
assistantRoutes.post("/review", rateLimit, async (c) => {
  await refreshRules("review");
  const result = await review("asked");
  return c.json({ ...(result ?? { added: 0, note: "No ANTHROPIC_API_KEY: only the rule checks ran." }), insights: insights.open() });
});

assistantRoutes.post("/insights/:key/dismiss", (c) =>
  insights.dismiss(c.req.param("key")) ? c.json({ ok: true }) : c.json({ error: "no open insight with that key" }, 404));
