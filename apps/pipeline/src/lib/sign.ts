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
 * While a secret is being rotated the header carries several v1 entries; any one may match.
 */
export function signTimestamped(body: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${hmac(`${t}.${body}`, secret)}`;
}

export function verifyTimestamped(
  body: string, header: string | undefined, secret: string,
  toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000),
) {
  if (!header) return false;
  let t = NaN;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("="), key = part.slice(0, i).trim(), value = part.slice(i + 1).trim();
    if (key === "t") t = Number(value);
    else if (key === "v1") v1.push(value);
  }
  if (!Number.isInteger(t) || !v1.length || Math.abs(nowSec - t) > toleranceSec) return false;
  const want = hmac(`${t}.${body}`, secret);
  return v1.some((sig) => safeEqual(want, sig));
}
