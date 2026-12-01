// All configuration comes from environment variables. Defaults are safe for the showcase.
const e = process.env;

export const env = {
  PORT: Number(e.PORT ?? 8787),
  MODE: (e.PIPELINE_MODE === "live" ? "live" : "showcase") as "showcase" | "live",
  DB_PATH: e.DB_PATH ?? ":memory:",
  PUBLIC_URL: e.PUBLIC_URL ?? "http://localhost:8787",

  CRM_WEBHOOK_URL: e.CRM_WEBHOOK_URL ?? "",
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
