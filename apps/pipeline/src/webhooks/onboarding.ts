// An external chatbot provider posts the finished interview here, signed with ONBOARDING_SECRET.
import { Hono } from "hono";
import { z } from "zod";
import { env } from "../config";
import { firstTime } from "../core/leads";
import { OnboardingError, TranscriptSchema, completeOnboarding, requireCustomer } from "../onboarding/complete";
import { verifyHmac } from "../lib/sign";

const Body = z.object({
  event_id: z.string().min(1),
  lead_id: z.string().min(1),
  completed_at: z.string().min(1),
  transcript: TranscriptSchema,
});

const app = new Hono();

app.post("/", async (c) => {
  const raw = await c.req.text();
  if (!verifyHmac(raw, c.req.header("x-onboarding-signature"), env.ONBOARDING_SECRET)) {
    return c.json({ error: "bad signature" }, 401);
  }

  let json: unknown;
  try { json = JSON.parse(raw); } catch { return c.json({ error: "invalid JSON" }, 400); }
  const parsed = Body.safeParse(json);
  if (!parsed.success) return c.json({ error: "invalid body", issues: parsed.error.issues }, 400);
  const { event_id, lead_id, transcript } = parsed.data;

  try {
    // Reject before recording the event id: a provider that retries after the payment
    // webhook lands must not be treated as a duplicate of the attempt that failed.
    requireCustomer(lead_id);
    if (!firstTime("onboarding", event_id)) return c.json({ ok: true, duplicate: true });
    const { nextUrl } = await completeOnboarding(lead_id, transcript);
    return c.json({ ok: true, next: nextUrl });
  } catch (e) {
    if (e instanceof OnboardingError) return c.json({ error: e.message }, e.status);
    throw e;
  }
});

export default app;
