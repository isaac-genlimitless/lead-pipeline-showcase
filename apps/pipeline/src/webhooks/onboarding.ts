// An external chatbot provider posts the finished interview here, signed with ONBOARDING_SECRET.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { env } from "../config";
import { OnboardingError, TranscriptSchema, completeOnboarding, requireCustomer } from "../onboarding/complete";
import { verifyHmac } from "../lib/sign";
import { once, readSigned } from "../lib/webhook";

const Body = z.object({
  event_id: z.string().min(1),
  lead_id: z.string().min(1),
  completed_at: z.string().min(1),
  transcript: TranscriptSchema,
});

const verify = (raw: string, c: Context) => verifyHmac(raw, c.req.header("x-onboarding-signature"), env.ONBOARDING_SECRET);

const app = new Hono();

app.post("/", async (c) => {
  const body = await readSigned(c, verify, Body);
  if (body instanceof Response) return body;
  const { event_id, lead_id, transcript } = body;

  try {
    // A lead that hasn't paid yet is rejected without using up the event id, and so is any
    // failed attempt (once() releases it), so the provider's retry is handled for real.
    requireCustomer(lead_id);
    return await once(c, "onboarding", event_id, async () => {
      const { nextUrl } = await completeOnboarding(lead_id, transcript);
      return c.json({ ok: true, next: nextUrl });
    });
  } catch (e) {
    if (e instanceof OnboardingError) return c.json({ error: e.message }, e.status);
    throw e;
  }
});

export default app;
