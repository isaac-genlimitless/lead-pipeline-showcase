import { Hono } from "hono";
import aop from "./aop";
import calendly from "./calendly";
import stripe from "./stripe";
import onboarding from "./onboarding";

export const webhooks = new Hono()
  .route("/aop", aop)
  .route("/calendly", calendly)
  .route("/stripe", stripe)
  .route("/onboarding", onboarding);
