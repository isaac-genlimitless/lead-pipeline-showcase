import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { live } from "../src/ai/agents";
import { ai, IntakeProfile, ReplyDraft, resetAi, type Turn } from "../src/ai";
import { env } from "../src/config";
import type { Message } from "../src/core/leads";
import { recent } from "../src/lib/events";
import { fresh } from "./helpers";

const BOOKING = "https://calendly.com/your-team/growth-call";
const ctx = { first_name: "Dana", booking_url: BOOKING };
const thread = (text: string): Message[] => [
  { role: "setter", text: "Hey Dana, saw your studio. Want more booked classes?", at: "2026-12-01T15:00:00Z" },
  { role: "prospect", text, at: "2026-12-01T15:01:00Z" },
];
const reply = (text: string) => ai.draftReply(thread(text), ctx);

const realKey = env.ANTHROPIC_API_KEY;
const realMake = live.make;
beforeEach(() => {
  fresh();
  resetAi();
  env.ANTHROPIC_API_KEY = "";
});
afterEach(() => {
  env.ANTHROPIC_API_KEY = realKey;
  live.make = realMake;
});

describe("reply setter (showcase path)", () => {
  it("extracts an email and a formatted phone number", async () => {
    const r = await reply("Sure! dana@coastalfit.com and my number is (415) 555-0132");
    assert.deepEqual(r.contact, { email: "dana@coastalfit.com", phone: "+14155550132" });
    assert.equal(r.intent, "interested");
  });

  it("normalises 11-digit and dotted numbers, and ignores short digit runs", async () => {
    assert.equal((await reply("call me 1-415-555-0132")).contact?.phone, "+14155550132");
    assert.equal((await reply("415.555.0132")).contact?.phone, "+14155550132");
    assert.equal((await reply("I have 12345 members")).contact, undefined);
  });

  it("includes the booking link once contact details are captured", async () => {
    const r = await reply("dana@coastalfit.com");
    assert.ok(r.message.includes(BOOKING));
    assert.ok(r.message.includes("Dana"));
  });

  it("asks for email and phone when interested without contact details", async () => {
    const r = await reply("Yes, I'm interested");
    assert.equal(r.intent, "interested");
    assert.ok(!r.message.includes(BOOKING));
    assert.match(r.message, /email and phone/);
  });

  it("answers questions and asks for an email", async () => {
    const r = await reply("How does this work?");
    assert.equal(r.intent, "question");
    assert.match(r.message, /whole lead flow/);
    assert.match(r.message, /email/);
  });

  it("leaves the door open when it is not a good time", async () => {
    const r = await reply("Not now, super busy this month");
    assert.equal(r.intent, "not_now");
    assert.ok(!r.message.includes(BOOKING));
  });

  it("closes politely on unsubscribe and keeps no contact details", async () => {
    const r = await reply("Please remove me from this, stop messaging me at dana@coastalfit.com");
    assert.equal(r.intent, "unsubscribe");
    assert.equal(r.contact, undefined);
    assert.ok(!r.message.includes(BOOKING));
  });

  it("hands off to a human on angry or legal messages", async () => {
    const r = await reply("This is spam, I'm calling my lawyer");
    assert.equal(r.handoff_to_human, true);
    assert.ok(!r.message.includes(BOOKING));
  });

  it("doesn't mistake an interested attorney, or someone named Sue, for a legal threat", async () => {
    const attorney = await reply("Yes, I'm a family law attorney and we need more consults. denise@wrightfamilylaw.com");
    assert.equal(attorney.handoff_to_human, false);
    assert.equal(attorney.intent, "interested");
    assert.equal(attorney.contact?.email, "denise@wrightfamilylaw.com");
    assert.ok(attorney.message.includes(BOOKING));
    for (const text of ["Sue here, I own the studio. Sure, tell me more", "We run a legal aid clinic, yes interested", "I send monthly reports to clients, sounds good"]) {
      assert.equal((await reply(text)).handoff_to_human, false, text);
    }
  });

  it("still hands off threats and accusations", async () => {
    for (const text of ["My attorney will be in touch.", "I'll sue you if you message me again", "I\u2019m reporting your account", "This is a scam", "See you in court", "Stop spamming me"]) {
      assert.equal((await reply(text)).handoff_to_human, true, text);
    }
  });

  it("always produces a draft that passes the schema", async () => {
    const inputs = ["", "ok", "yes!", "why?", "stop", "later", "x@y.co", "5551234567", "scam", "a".repeat(5000)];
    for (const text of inputs) {
      const r = await reply(text);
      assert.doesNotThrow(() => ReplyDraft.parse(r), `input: ${text.slice(0, 20)}`);
    }
  });

  it("logs one ai event per call", async () => {
    await reply("dana@coastalfit.com 415-555-0132");
    const events = recent().filter((e) => e.dir === "ai");
    assert.equal(events.length, 1);
    assert.equal(events[0].summary, "ReplyDraft intent=interested contact=email+phone");
  });
});

const transcript: Turn[] = [
  { role: "bot", text: "Welcome! What's the name of your business?" },
  { role: "customer", text: "Coastal Fit Studio" },
  { role: "bot", text: "Great. What niche or industry are you in?" },
  { role: "customer", text: "Boutique fitness" },
  { role: "bot", text: "What do you offer?" },
  { role: "customer", text: "Small-group strength classes and a 6-week transformation program" },
  { role: "bot", text: "Who is your ideal customer?" },
  { role: "customer", text: "Busy professionals in San Diego aged 28 to 45" },
  { role: "bot", text: "How many leads per month would you like?" },
  { role: "customer", text: "About 1,200 would be great" },
  { role: "bot", text: "What tone should we use for your brand?" },
  { role: "customer", text: "Upscale but warm" },
  { role: "bot", text: "Anything we should avoid saying?" },
  { role: "customer", text: "Weight loss promises, before and after photos" },
];

describe("intake (showcase path)", () => {
  it("extracts a profile from a realistic transcript", async () => {
    const p = await ai.extractIntake(transcript);
    assert.deepEqual(p, {
      business_name: "Coastal Fit Studio",
      niche: "Boutique fitness",
      offer: "Small-group strength classes and a 6-week transformation program",
      ideal_customer: "Busy professionals in San Diego aged 28 to 45",
      monthly_lead_goal: 1200,
      brand_tone: "premium",
      must_avoid: ["Weight loss promises", "before and after photos"],
    });
    assert.doesNotThrow(() => IntakeProfile.parse(p));
    assert.equal(recent().filter((e) => e.summary === "IntakeProfile Coastal Fit Studio").length, 1);
  });

  it("keeps phrases that start with 'no' intact in must_avoid", async () => {
    const t = transcript.slice(0, -1).concat({ role: "customer", text: "No pain no gain, don't say \"shred\"" });
    assert.deepEqual((await ai.extractIntake(t)).must_avoid, ["No pain no gain", "shred"]);
  });

  it("defaults the goal to 0 and the tone to friendly", async () => {
    const t = transcript.map((turn) =>
      turn.text === "About 1,200 would be great" ? { ...turn, text: "not sure yet" }
      : turn.text === "Upscale but warm" ? { ...turn, text: "Just be ourselves" }
      : turn);
    const p = await ai.extractIntake(t);
    assert.equal(p.monthly_lead_goal, 0);
    assert.equal(p.brand_tone, "friendly");
  });

  it("reads goals written in words or with k", async () => {
    const goal = async (text: string) => (await ai.extractIntake(transcript.map((turn) =>
      turn.text === "About 1,200 would be great" ? { ...turn, text } : turn))).monthly_lead_goal;
    const cases: [string, number][] = [
      ["Maybe fifty a month to start", 50], ["Twenty-five", 25], ["two hundred and fifty", 250],
      ["a hundred or so", 100], ["two dozen", 24], ["2k", 2000], ["1.5k a month", 1500],
      ["around 40, maybe fifty later", 40], ["fifty, maybe 60", 50], ["no one knows yet", 0],
    ];
    for (const [text, want] of cases) assert.equal(await goal(text), want, text);
  });

  it("throws a clear error when there is no business name", async () => {
    await assert.rejects(ai.extractIntake(transcript.slice(2)), /no business name/);
  });
});

describe("live path", () => {
  const fakeClient = (create: (p?: unknown) => Promise<unknown>) =>
    () => ({ messages: { create } }) as unknown as ReturnType<typeof live.make>;

  it("falls back to the showcase answer and hands off when the call fails", async () => {
    env.ANTHROPIC_API_KEY = "sk-ant-dummy";
    live.make = fakeClient(async () => { throw new Error("network down"); });
    const r = await reply("dana@coastalfit.com");
    assert.equal(r.handoff_to_human, true);
    assert.ok(r.message.includes(BOOKING));
    assert.equal((recent().find((e) => e.dir === "ai")?.data as { via: string }).via, "showcase");
  });

  const answer = (json: unknown, stop_reason = "end_turn") => async () =>
    ({ stop_reason, content: [{ type: "thinking", thinking: "" }, { type: "text", text: typeof json === "string" ? json : JSON.stringify(json) }] });

  it("falls back when the model's answer fails validation", async () => {
    env.ANTHROPIC_API_KEY = "sk-ant-dummy";
    live.make = fakeClient(answer({ message: "", intent: "maybe" }));
    const r = await reply("stop");
    assert.equal(r.handoff_to_human, true);
    assert.equal(r.intent, "unsubscribe");
  });

  it("falls back on a refusal, a cut-off answer, or an answer that isn't JSON", async () => {
    env.ANTHROPIC_API_KEY = "sk-ant-dummy";
    const valid = { message: "Happy to help!", intent: "question", handoff_to_human: false };
    for (const [make, error] of [
      [answer(valid, "refusal"), "model refused"],
      [answer('{"message": "Happy to', "max_tokens"), "answer was cut off (max_tokens)"],
      [answer("Sure! Here you go"), "model answer was not JSON"],
    ] as const) {
      live.make = fakeClient(make);
      assert.equal((await reply("what do you do?")).handoff_to_human, true);
      assert.equal((recent().filter((e) => e.dir === "ai").at(-1)?.data as { error: string }).error, error);
    }
  });

  it("asks for structured output, not a forced tool call, and uses a valid answer as-is", async () => {
    env.ANTHROPIC_API_KEY = "sk-ant-dummy";
    const valid = { message: "Happy to help!", intent: "question", handoff_to_human: false };
    let params: any;
    live.make = fakeClient(async (p?: unknown) => { params = p; return answer(valid)(); });
    assert.deepEqual(await reply("what do you do?"), valid);
    assert.equal(params.tool_choice, undefined);
    assert.equal(params.tools, undefined);
    assert.equal(params.output_config.format.type, "json_schema");
    assert.deepEqual(params.output_config.format.schema.properties.intent.enum, ["interested", "question", "not_now", "unsubscribe"]);
  });

  it("intake agent reads a structured answer too", async () => {
    env.ANTHROPIC_API_KEY = "sk-ant-dummy";
    const profile = { business_name: "Coastal Fit", niche: "fitness", offer: "classes", ideal_customer: "locals", monthly_lead_goal: 30, brand_tone: "friendly", must_avoid: [] };
    live.make = fakeClient(answer(profile));
    assert.deepEqual(await ai.extractIntake([{ role: "customer", text: "hi" }]), profile);
  });
});
