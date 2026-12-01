import { test } from "node:test";
import assert from "node:assert/strict";
import { onboardingToken, readOnboardingToken } from "../src/lib/tokens";

test("onboarding tokens round-trip and reject tampering", () => {
  const t = onboardingToken("lead_abc123");
  assert.equal(readOnboardingToken(t), "lead_abc123");
  assert.equal(readOnboardingToken(t.replace("abc", "abd")), null);
  assert.equal(readOnboardingToken("garbage"), null);
});
