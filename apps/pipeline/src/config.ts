// All configuration comes from environment variables. Defaults are safe for the showcase.
const e = process.env;

export const env = {
  PORT: Number(e.PORT ?? 8787),
  MODE: (e.PIPELINE_MODE === "live" ? "live" : "showcase") as "showcase" | "live",
  DB_PATH: e.DB_PATH ?? ":memory:",
  PUBLIC_URL: e.PUBLIC_URL ?? "http://localhost:8787",

  CRM_WEBHOOK_URL: e.CRM_WEBHOOK_URL ?? "",
  // Answers contact.lookup with the CRM's record for a person. Defaults to the CRM webhook URL.
  CRM_LOOKUP_URL: e.CRM_LOOKUP_URL || e.CRM_WEBHOOK_URL || "",
  AOP_WEBHOOK_URL: e.AOP_WEBHOOK_URL ?? "",
  SMS_WEBHOOK_URL: e.SMS_WEBHOOK_URL ?? "",
  OUTBOUND_SIGNING_SECRET: e.OUTBOUND_SIGNING_SECRET ?? "dev-outbound-secret",

  AOP_SECRET: e.AOP_SECRET ?? "dev-aop-secret",
  CALENDLY_SIGNING_KEY: e.CALENDLY_SIGNING_KEY ?? "dev-calendly-key",
  STRIPE_WEBHOOK_SECRET: e.STRIPE_WEBHOOK_SECRET ?? "whsec_dev",
  ONBOARDING_SECRET: e.ONBOARDING_SECRET ?? "dev-onboarding-secret",

  CALENDLY_URL: e.CALENDLY_URL ?? "https://calendly.com/your-team/growth-call",

  ANTHROPIC_API_KEY: e.ANTHROPIC_API_KEY ?? "",
  AI_MODEL: e.AI_MODEL ?? "claude-sonnet-5-5",
};

export const isShowcase = () => env.MODE === "showcase";

// The defaults above are public, so in live mode anyone could sign a fake Stripe payment with them.
const SECRETS = ["OUTBOUND_SIGNING_SECRET", "AOP_SECRET", "CALENDLY_SIGNING_KEY", "STRIPE_WEBHOOK_SECRET", "ONBOARDING_SECRET"] as const;

/** Called at startup: live mode refuses to run on the built-in dev secrets. */
export function assertLiveSecrets(vars: NodeJS.ProcessEnv = e) {
  if (env.MODE !== "live") return;
  const missing = SECRETS.filter((k) => !vars[k]);
  if (missing.length) throw new Error(`PIPELINE_MODE=live needs real secrets; set ${missing.join(", ")}`);
}
