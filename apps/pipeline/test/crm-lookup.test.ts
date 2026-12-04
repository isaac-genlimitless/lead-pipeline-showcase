// Before the setter writes, the pipeline asks the CRM whether it knows the person. Known: the
// setter gets the whole CRM record. Unknown: it works from what the AOP sent.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fresh, fixture, postWebhook } from "./helpers";
import { env } from "../src/config";
import { ai, resetAi, type ReplyContext, type ReplyDraft } from "../src/ai";
import { live } from "../src/ai/agents";
import { leadData, setterPrompt } from "../src/ai/context";
import { leads, type Message } from "../src/core/leads";
import { outbox } from "../src/lib/outbound";

const realKey = env.ANTHROPIC_API_KEY;
const realMake = live.make;
beforeEach(() => { fresh(); env.ANTHROPIC_API_KEY = ""; });
afterEach(() => { resetAi(); env.MODE = "showcase"; env.ANTHROPIC_API_KEY = realKey; live.make = realMake; });

const DRAFT: ReplyDraft = { message: "Love that. When are you hoping to open?", intent: "interested", handoff_to_human: false };

/** Swap the AI for a fake and record everything it was given. */
function spyDraft(draft: Partial<ReplyDraft> = {}) {
  const calls: { thread: Message[]; ctx: ReplyContext }[] = [];
  ai.draftReply = async (thread, ctx) => { calls.push({ thread, ctx }); return { ...DRAFT, ...draft }; };
  return calls;
}

const reply = (handle: string, text: string, extra: object = {}) => ({
  event_id: `evt_${Math.random().toString(36).slice(2)}`, type: "message.received", platform: "instagram",
  handle, conversation_id: `conv_${handle}`, text, received_at: "2026-12-01T15:20:00Z", ...extra,
});

/** Replace fetch: contact.lookup gets `lookup`'s answer, every other CRM/AOP call gets a 200. */
function fakeCrm(lookup: () => Response) {
  const realFetch = globalThis.fetch, saved = { ...env };
  const seen: string[] = [];
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    const event = JSON.parse(String(init.body)).event ?? "aop";
    seen.push(event);
    return event === "contact.lookup" ? lookup() : new Response(null, { status: 200 });
  }) as typeof fetch;
  Object.assign(env, { MODE: "live", CRM_WEBHOOK_URL: "http://crm.test/hook", CRM_LOOKUP_URL: "http://crm.test/lookup", AOP_WEBHOOK_URL: "http://aop.test/hook" });
  return { seen, restore: () => { globalThis.fetch = realFetch; Object.assign(env, saved); } };
}

test("not in the CRM: the setter gets the AOP profile, and the lookup runs before anything is sent", async () => {
  const calls = spyDraft();
  await postWebhook("aop", fixture("aop-opener-sent.json"));
  assert.equal((await postWebhook("aop", fixture("aop-reply-interested.json"))).status, 200);

  const { ctx } = calls[0];
  assert.deepEqual(ctx.crm, { found: false });
  assert.equal(ctx.lead?.profile?.bio, "Small-group strength + sunrise classes in Encinitas. Founder @danaruiz.fit");
  assert.equal(ctx.lead?.profile?.followers, 4820);

  const crmEvents = outbox().map((o) => o.event ?? `aop:${o.text}`);
  const lookupAt = crmEvents.indexOf("contact.lookup");
  assert.ok(lookupAt >= 0, "looked up");
  assert.ok(lookupAt < crmEvents.findIndex((e) => e.startsWith("aop:")), "lookup before the DM");
  const sent = outbox("crm").find((o) => o.event === "contact.lookup")!.data;
  assert.equal(sent.handle, "@coastal.fit.studio");
  assert.equal(sent.profile_url, "https://instagram.com/coastal.fit.studio");
  assert.equal(sent.full_name, "Dana Ruiz");

  const prompt = setterPrompt(calls[0].thread, ctx);
  assert.match(prompt, /no record for this person yet/);
  assert.match(prompt, /"location": "Encinitas, CA"/);
  assert.match(prompt, /"crm_contact": null/);
});

test("in the CRM: the setter gets the whole record and the lead takes the CRM's contact details", async () => {
  const calls = spyDraft();
  assert.equal((await postWebhook("aop", fixture("aop-reply-known-contact.json"))).status, 200);

  const { ctx } = calls[0];
  assert.ok(ctx.crm?.found);
  if (!ctx.crm?.found) return;
  assert.equal(ctx.crm.match, "social_handle");
  assert.equal(ctx.crm.contact.company, "Summit Yoga Co.");
  assert.equal((ctx.crm.contact.notes as unknown[]).length, 2);
  assert.deepEqual(ctx.crm.contact.custom_fields, { studio_size: "2 locations", monthly_members: 340, current_marketing: "Boosted posts, word of mouth" });

  const lead = leads.all()[0];
  assert.equal(lead.email, "maya@summityoga.co");
  assert.equal(lead.phone, "+13035550187");
  assert.equal(lead.first_name, "Maya");
  assert.equal(lead.crm_contact_id, "crm_c_20418");
  assert.equal(lead.stage, "CONTACT_CAPTURED");
  assert.equal(ctx.lead?.email, "maya@summityoga.co", "the setter sees the adopted details");

  const prompt = setterPrompt(calls[0].thread, ctx);
  assert.match(prompt, /already in the CRM \(matched on social_handle\)/);
  assert.match(prompt, /No-show on the call/);
  assert.match(prompt, /"bio": "Two studios, one community/);
});

test("in the CRM: the rule-based setter offers the link instead of asking for details on file", async () => {
  await postWebhook("aop", fixture("aop-reply-known-contact.json"));
  const dm = outbox("aop").at(-1)!;
  const lead = leads.all()[0];
  assert.ok(dm.text.includes(`?utm_content=${lead.id}`), dm.text);
  assert.doesNotMatch(dm.text, /email|phone number/);
  assert.match(dm.text, /Maya/);
});

test("a lookup that fails fails the webhook before the setter writes, and the retry goes through", async () => {
  const calls = spyDraft();
  let down = true;
  const crm = fakeCrm(() => down ? new Response("busy", { status: 503 }) : Response.json({ found: false }));
  const evt = reply("@new.person", "Yes, tell me more");
  try {
    assert.equal((await postWebhook("aop", evt)).status, 500);
    assert.equal(calls.length, 0, "no draft without a lookup");
    assert.ok(!crm.seen.includes("aop"), "nothing sent to the prospect");
    down = false;
    assert.equal((await postWebhook("aop", evt)).status, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].ctx.crm, { found: false });
    assert.equal(calls[0].thread.filter((m) => m.role === "prospect").length, 1, "the retry doesn't repeat the message");
  } finally {
    crm.restore();
  }
});

test("an answer that isn't a lookup result fails the webhook too", async () => {
  const calls = spyDraft();
  const crm = fakeCrm(() => new Response("<html>ok</html>", { status: 200 }));
  try {
    assert.equal((await postWebhook("aop", reply("@new.person", "Yes"))).status, 500);
    assert.equal(calls.length, 0);
  } finally {
    crm.restore();
  }
});

test("live: every field the CRM returns reaches the setter, and AOP extras are kept", async () => {
  const calls = spyDraft();
  const record = {
    id: "crm_9", first_name: "Lee", email: "lee@ex.co", phone: "+1 (415) 555-0100", tags: ["vip"],
    custom_fields: { budget: "$2k/mo" }, opportunities: [{ name: "Deal", stage: "Proposal sent" }], lifetime_value: 0,
  };
  const crm = fakeCrm(() => Response.json({ found: true, match: "email", contact: record }));
  try {
    const evt = reply("@lee", "Hi again", { profile: { headline: "Owner at Lee Fitness" }, language: "en", account_type: "business" });
    assert.equal((await postWebhook("aop", evt)).status, 200);
  } finally {
    crm.restore();
  }
  const { ctx } = calls[0];
  assert.deepEqual(ctx.crm, { found: true, match: "email", contact: record });
  assert.deepEqual(ctx.lead?.profile, { headline: "Owner at Lee Fitness", language: "en", account_type: "business" });
  assert.equal(ctx.lead?.phone, "+14155550100", "CRM phone normalised");
});

test("a CRM record marked do-not-contact is handed to the team: no draft, no DM", async () => {
  const calls = spyDraft();
  const crm = fakeCrm(() => Response.json({ found: true, contact: { id: "crm_dnc", do_not_contact: true } }));
  try {
    assert.equal((await postWebhook("aop", reply("@dnc", "hello?"))).status, 200);
    assert.equal(calls.length, 0);
    assert.ok(!crm.seen.includes("aop"));
    assert.ok(crm.seen.includes("conversation.log"));
  } finally {
    crm.restore();
  }
});

test("the live setter's prompt carries the lead data, and big CRM fields are trimmed to fit", async () => {
  const lead = leads.upsertByHandle("instagram", "@big", "conv_big");
  const notes = Array.from({ length: 100 }, (_, i) => ({ text: `note ${i}` }));
  const ctx: ReplyContext = {
    booking_url: "https://cal.test/x", lead,
    crm: { found: true, match: "email", contact: { id: "c1", notes, essay: "x".repeat(5000) } },
  };
  const data = leadData(ctx) as { crm_contact: { notes: unknown[]; essay: string } };
  assert.equal(data.crm_contact.notes[0], "[60 earlier items left out]");
  assert.deepEqual(data.crm_contact.notes.at(-1), { text: "note 99" }, "newest kept");
  assert.ok(data.crm_contact.essay.endsWith("…[cut]") && data.crm_contact.essay.length < 2100);

  env.ANTHROPIC_API_KEY = "sk-ant-dummy";
  let sent = "";
  live.make = () => ({
    messages: {
      create: async (p: { messages: { content: string }[] }) => {
        sent = p.messages[0].content;
        return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(DRAFT) }] };
      },
    },
  }) as unknown as ReturnType<typeof live.make>;
  const thread: Message[] = [{ role: "prospect", text: "hey", at: "2026-12-01T15:00:00Z" }];
  assert.deepEqual(await ai.draftReply(thread, ctx), DRAFT);
  assert.match(sent, /<lead_data>[\s\S]*"crm_contact"[\s\S]*note 99[\s\S]*<\/lead_data>/);
  assert.match(sent, /\[2026-12-01T15:00:00Z\] prospect: hey/);
});
