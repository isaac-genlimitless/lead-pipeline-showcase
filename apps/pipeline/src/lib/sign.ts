// Webhook signatures. Every inbound webhook is verified and every outbound one is signed.
import { createHmac, timingSafeEqual } from "node:crypto";

export const hmac = (body: string, secret: string) =>
  createHmac("sha256", secret).update(body).digest("hex");

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Plain scheme (AOP, onboarding, our outbound calls): header = hex HMAC-SHA256 of the raw body. */
export const verifyHmac = (body: string, signature: string | undefined, secret: string) =>
  !!signature && safeEqual(hmac(body, secret), signature);

/**
 * Timestamped scheme used by Stripe and Calendly: header "t=<unix>,v1=<hex>",
 * where hex = HMAC-SHA256 of "<t>.<raw body>". Rejects anything older than `toleranceSec`.
 */
export function signTimestamped(body: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${hmac(`${t}.${body}`, secret)}`;
}

export function verifyTimestamped(
  body: string, header: string | undefined, secret: string,
  toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000),
) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=") as [string, string]));
  const t = Number(parts.t);
  if (!t || !parts.v1 || Math.abs(nowSec - t) > toleranceSec) return false;
  return safeEqual(hmac(`${t}.${body}`, secret), parts.v1);
}
