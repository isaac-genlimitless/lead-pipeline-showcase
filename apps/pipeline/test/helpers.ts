// Shared test helpers: fresh DB per test, fixed clock, and signed webhook requests.
import { readFileSync } from "node:fs";
import { env } from "../src/config";
import { resetDb } from "../src/db";
import { setClock } from "../src/lib/clock";
import { clearEvents } from "../src/lib/events";
import { hmac, signTimestamped } from "../src/lib/sign";
import { app } from "../src/server";

export function fresh(at = "2026-12-01T15:00:00Z") {
  env.MODE = "showcase";
  resetDb();
  clearEvents();
  setClock(at);
}

export const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");

type Scheme = "hmac" | "timestamped";
const HEADER: Record<string, [string, Scheme, () => string]> = {
  aop:        ["x-aop-signature", "hmac", () => env.AOP_SECRET],
  onboarding: ["x-onboarding-signature", "hmac", () => env.ONBOARDING_SECRET],
  calendly:   ["calendly-webhook-signature", "timestamped", () => env.CALENDLY_SIGNING_KEY],
  stripe:     ["stripe-signature", "timestamped", () => env.STRIPE_WEBHOOK_SECRET],
};

/** POST a correctly signed body to /webhooks/<source>. Pass sign=false to test rejection. */
export function postWebhook(source: keyof typeof HEADER, body: string | object, sign = true) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const [name, scheme, secret] = HEADER[source];
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sign) headers[name] = scheme === "hmac" ? hmac(raw, secret()) : signTimestamped(raw, secret());
  return app.request(`/webhooks/${source}`, { method: "POST", headers, body: raw });
}
