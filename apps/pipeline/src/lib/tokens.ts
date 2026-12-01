// Signed links for the onboarding chat. The token names the lead and can't be forged
// without ONBOARDING_SECRET. Stripe puts the link in the welcome email.
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../config";

const sig = (leadId: string) =>
  createHmac("sha256", env.ONBOARDING_SECRET).update(`onboard:${leadId}`).digest("hex").slice(0, 32);

export const onboardingToken = (leadId: string) => `${leadId}.${sig(leadId)}`;

/** Returns the lead id, or null if the token is malformed or was tampered with. */
export function readOnboardingToken(token: string): string | null {
  const i = token.lastIndexOf(".");
  if (i <= 0) return null;
  const leadId = token.slice(0, i);
  const given = Buffer.from(token.slice(i + 1)), want = Buffer.from(sig(leadId));
  return given.length === want.length && timingSafeEqual(given, want) ? leadId : null;
}

export const onboardingLink = (leadId: string) => `${env.PUBLIC_URL}/onboard/${onboardingToken(leadId)}`;
