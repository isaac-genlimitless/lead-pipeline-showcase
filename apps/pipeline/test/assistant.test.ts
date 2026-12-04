// The pipeline assistant: numbers, rule insights, the trigger, the read-only tools, chat and review.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ai, resetAi } from "../src/ai";
import { assistantClient, chat, review, reviewState } from "../src/assistant/agent";
import { settled, startAssistant } from "../src/assistant";
import { snapshot } from "../src/assistant/metrics";
import { resetRateLimit } from "../src/assistant/routes";
import { insights, refreshRules } from "../src/assistant/store";
import { readQuery } from "../src/assistant/tools";
import { env } from "../src/config";
import { leads } from "../src/core/leads";
import type { Stage } from "../src/core/stages";
import { getDb } from "../src/db";
import { HOUR, setClock } from "../src/lib/clock";
import { recent } from "../src/lib/events";
import { outbox } from "../src/lib/outbound";
import { app } from "../src/server";
import { fixture, fresh, postWebhook } from "./helpers";

const T0 = "2026-12-01T15:00:00Z";
const at = (hours: number) => new Date(new Date(T0).getTime() + hours * HOUR).toISOString();

let n = 0;
/** A lead that went through `stages` at the given hours after T0. */
function seed(platform: string, stages: [Stage, number][], extra: Partial<{ first_name: string; call_at: string; sms_opt_out: boolean }> = {}) {
  const l = leads.upsertByHandle(platform, `@lead${++n}`);
  const history = stages.map(([stage, h]) => ({ stage, at: at(h) }));
  getDb().prepare("UPDATE leads SET stage = ?, stage_history = ?, created_at = ? WHERE id = ?")
    .run(stages.at(-1)![0], JSON.stringify(history), history[0].at, l.id);
  leads.update(l.id, extra);
  return l.id;
}
const keys = () => insights.open().map((i) => i.key).sort();

const saved = { key: env.ANTHROPIC_API_KEY, notify: env.ASSISTANT_NOTIFY_URL, token: env.ASSISTANT_TOKEN, make: assistantClient.make, web: env.ASSISTANT_WEB_SEARCH };
beforeEach(() => {
  fresh(T0);
  resetAi();
  resetRateLimit();
  reviewState.reset();
  env.ANTHROPIC_API_KEY = "";
  env.ASSISTANT_NOTIFY_URL = "";
  env.ASSISTANT_TOKEN = "";
});
afterEach(() => {
  env.ANTHROPIC_API_KEY = saved.key;
  env.ASSISTANT_NOTIFY_URL = saved.notify;
  env.ASSISTANT_TOKEN = saved.token;
  env.ASSISTANT_WEB_SEARCH = saved.web;
  assistantClient.make = saved.make;
  env.MODE = "showcase";
});

describe("snapshot", () => {
  it("counts how far leads got, step conversion and median time per step", () => {
    seed("instagram", [["OUTREACH_SENT", 0]]);
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 2]]);
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CONTACT_CAPTURED", 3]]);
    seed("facebook", [["OUTREACH_SENT", 0], ["REPLIED", 4], ["CUSTOMER", 10]]); // paid from a forwarded link
    const s = snapshot();
    assert.equal(s.total_leads, 4);
    assert.equal(s.reached.REPLIED, 3);
    assert.equal(s.reached.CONTACT_CAPTURED, 2, "a lead that skipped a stage still counts as past it");
    const replied = s.steps.find((st) => st.from === "OUTREACH_SENT")!;
    assert.deepEqual([replied.entered, replied.advanced, replied.rate, replied.median_hours], [4, 3, 75, 2]);
    assert.equal(s.platforms.find((p) => p.platform === "facebook")!.customers, 1);
  });
});

describe("rule insights", () => {
  it("flags a prospect left waiting after the setter hands off, and clears it once answered", async () => {
    ai.draftReply = async () => ({ message: "x", intent: "question", handoff_to_human: true });
    await postWebhook("aop", fixture("aop-opener-sent.json"));
    await postWebhook("aop", fixture("aop-reply-interested.json"));

    setClock(at(0.1)); // 6 minutes: not yet "waiting"
    assert.ok(!keys().includes("unanswered") && !(await refreshRules("t")).opened.some((i) => i.key === "unanswered"));

    setClock(at(2));
    const { opened } = await refreshRules("t");
    const u = opened.find((i) => i.key === "unanswered")!;
    assert.equal(u.severity, "high");
    assert.match(u.title, /1 prospect waiting/);
    assert.ok(recent().some((e) => e.dir === "insight" && e.summary.includes("waiting for a reply")), "announced in the event log");
    assert.equal((await refreshRules("t")).opened.length, 0, "announced once, not on every check");

    leads.appendMessage(leads.all()[0].id, "setter", "Sorry for the wait! Here's how it works…");
    const { resolved } = await refreshRules("t");
    assert.deepEqual(resolved, ["unanswered"]);
    assert.equal(insights.get("unanswered")!.status, "resolved");
  });

  it("flags stuck leads by stage, with the paying ones as high", async () => {
    const a = seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CONTACT_CAPTURED", 2]]);
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CALL_BOOKED", 2], ["CUSTOMER", 5]]);
    setClock(at(30));
    assert.deepEqual(keys(), []);
    await refreshRules("t");
    assert.deepEqual(keys(), [], "nothing is stuck after 30h");

    setClock(at(80));
    await refreshRules("t");
    assert.deepEqual(keys(), ["stuck:CONTACT_CAPTURED", "stuck:CUSTOMER"]);
    assert.equal(insights.get("stuck:CUSTOMER")!.severity, "high");
    assert.deepEqual(insights.get("stuck:CONTACT_CAPTURED")!.lead_ids, [a]);
  });

  it("flags a call that happened without a payment", async () => {
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CALL_BOOKED", 2]], { call_at: at(20), first_name: "Dana" });
    setClock(at(50));
    await refreshRules("t");
    assert.match(insights.get("calls-no-close")!.detail, /Dana/);
  });

  it("keeps a dismissed insight quiet while it lasts, and raises it again after it resolves and comes back", async () => {
    const id = seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CONTACT_CAPTURED", 2]]);
    setClock(at(60));
    await refreshRules("t");
    assert.ok(insights.dismiss("stuck:CONTACT_CAPTURED"));
    assert.equal((await refreshRules("t")).opened.length, 0);
    assert.deepEqual(keys(), []);

    getDb().prepare("UPDATE leads SET stage = 'CALL_BOOKED' WHERE id = ?").run(id);
    await refreshRules("t");
    getDb().prepare("UPDATE leads SET stage = 'CONTACT_CAPTURED' WHERE id = ?").run(id);
    assert.deepEqual((await refreshRules("t")).opened.map((i) => i.key), ["stuck:CONTACT_CAPTURED"]);
  });

  it("finds the biggest drop-off and a gap between platforms once there are enough leads", async () => {
    for (let i = 0; i < 6; i++) seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CONTACT_CAPTURED", 2], ["CALL_BOOKED", 3]]);
    for (let i = 0; i < 6; i++) seed("facebook", [["OUTREACH_SENT", 0], ["REPLIED", 1], ...(i < 1 ? [["CONTACT_CAPTURED", 2], ["CALL_BOOKED", 3]] as [Stage, number][] : [])]);
    setClock(at(5));
    await refreshRules("t");
    assert.ok(!keys().includes("dropoff:REPLIED"), "replies from 4 hours ago haven't had time to move on");

    setClock(at(100));
    await refreshRules("t");
    const k = keys();
    assert.ok(k.includes("dropoff:REPLIED"), k.join());
    assert.match(insights.get("dropoff:REPLIED")!.title, /Replied → Contact captured \(58\.3% move on\)/);
    assert.ok(!k.some((x) => x.startsWith("dropoff:CALL_BOOKED")), "calls with no date yet aren't counted as lost");
    assert.ok(k.includes("platform-gap:instagram:facebook"));
    assert.match(insights.get("platform-gap:instagram:facebook")!.title, /Instagram books 100% of replies; Facebook only 16\.7%/);
  });

  it("says nothing about patterns from a handful of leads", async () => {
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1]]);
    seed("facebook", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CONTACT_CAPTURED", 2]]);
    setClock(at(5));
    await refreshRules("t");
    assert.deepEqual(insights.open().filter((i) => i.kind === "pattern"), []);
  });

  it("flags an integration that keeps failing", async () => {
    getDb().prepare("INSERT INTO outbox (target, payload, dry_run, status, at) VALUES ('crm', '{}', 0, 502, ?), ('crm', '{}', 0, 0, ?), ('crm', '{}', 1, 202, ?)")
      .run(at(0), at(0.5), at(0.5));
    setClock(at(1));
    await refreshRules("t");
    const f = insights.get("outbound-failing:crm")!;
    assert.match(f.title, /CRM calls are failing \(2 in 24h\)/);
    assert.equal(f.severity, "high");
  });

  it("posts new high and medium insights to the notify webhook, not low ones", async () => {
    env.ASSISTANT_NOTIFY_URL = "https://hooks.example.com/alerts";
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CALL_BOOKED", 2], ["CUSTOMER", 3]]);
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CALL_BOOKED", 2]], { call_at: at(90) });
    setClock(at(80));
    await refreshRules("t");
    assert.ok(keys().includes("calls-next-24h"), "the low one is open");
    const posted = outbox("notify" as never).map((o) => o.insight.key);
    assert.deepEqual(posted, ["stuck:CUSTOMER"]);
  });
});

describe("trigger", () => {
  it("re-checks when something happens in the pipeline, with no timer", async () => {
    const stop = startAssistant();
    try {
      ai.draftReply = async () => ({ message: "x", intent: "question", handoff_to_human: true });
      await postWebhook("aop", fixture("aop-opener-sent.json"));
      setClock(at(3)); // the reply below is stamped now; the check that follows it sees it as new
      await postWebhook("aop", fixture("aop-reply-interested.json"));
      await settled();
      assert.deepEqual(keys(), [], "a reply that just came in isn't waiting yet");

      setClock(at(5));
      await postWebhook("aop", { ...JSON.parse(fixture("aop-opener-sent.json")), event_id: "x-2", handle: "@other" });
      await settled();
      assert.deepEqual(keys(), ["unanswered"]);
    } finally {
      stop();
    }
  });
});

describe("read-only queries", () => {
  it("answers SELECTs and refuses anything that writes", () => {
    seed("instagram", [["OUTREACH_SENT", 0]]);
    assert.deepEqual(readQuery("SELECT count(*) AS n FROM leads;").rows, [{ n: 1 }]);
    assert.throws(() => readQuery("DELETE FROM leads"), /Only SELECT/);
    assert.throws(() => readQuery("SELECT 1; DELETE FROM leads"), /one statement/);
    assert.throws(() => readQuery("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c"), /Recursive/);
    assert.throws(() => readQuery("WITH x AS (SELECT 1) DELETE FROM leads"));
    assert.equal(leads.all().length, 1, "nothing was deleted");
    getDb().prepare("UPDATE leads SET first_name = 'still writable' WHERE 1").run(); // the pipeline itself can still write
  });

  it("caps the rows it returns", () => {
    const r = readQuery("WITH a(x) AS (VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10)) SELECT * FROM a, a AS b, a AS c");
    assert.equal(r.rows.length, 200);
    assert.ok(r.truncated);
  });
});

/** A stand-in for Claude that plays back the given responses in order and records each request. */
function fakeClaude(responses: object[]) {
  const requests: any[] = [];
  assistantClient.make = () => ({
    beta: { messages: { create: async (p: any) => { requests.push({ ...p, messages: [...p.messages] }); return responses.shift() as any; } } },
  });
  return requests;
}

describe("chat", () => {
  it("without an API key, answers from the rules: problems, and a specific lead", async () => {
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CONTACT_CAPTURED", 2]], { first_name: "Dana" });
    setClock(at(60));
    const problems = await chat([{ role: "user", text: "Anything stuck?" }]);
    assert.equal(problems.via, "rules");
    assert.match(problems.answer, /stuck at "Contact captured"/);
    const who = await chat([{ role: "user", text: "Where is Dana at?" }]);
    assert.match(who.answer, /Dana \(@lead\d+ on instagram\) is at "Contact captured"/);
  });

  it("runs the tool loop with Claude and returns its answer", async () => {
    env.ANTHROPIC_API_KEY = "test";
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1]]);
    const requests = fakeClaude([
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "query_database", input: { sql: "SELECT count(*) AS n FROM leads" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "You have 1 lead." }] },
    ]);
    const r = await chat([{ role: "user", text: "How many leads?" }]);
    assert.deepEqual(r, { answer: "You have 1 lead.", via: "claude", tools_used: ["query_database"] });
    assert.equal(requests[0].model, env.ASSISTANT_MODEL);
    assert.deepEqual(requests[0].fallbacks, "default");
    assert.ok(requests[0].tools.some((t: any) => t.type === "web_search_20260209"));
    assert.match(requests[0].messages[0].content, /<context>Now: .*How many leads\?$/s);
    const result = requests[1].messages.at(-1).content[0];
    assert.equal(result.tool_use_id, "t1");
    assert.equal(JSON.parse(result.content).rows[0].n, 1);
  });

  it("hands a failed tool back to Claude as an error, and falls back to the rules if Claude fails", async () => {
    env.ANTHROPIC_API_KEY = "test";
    env.ASSISTANT_WEB_SEARCH = false;
    const requests = fakeClaude([
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "query_database", input: { sql: "DROP TABLE leads" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] },
    ]);
    await chat([{ role: "user", text: "drop it" }]);
    assert.ok(!requests[0].tools.some((t: any) => t.type?.startsWith("web_search")));
    assert.equal(requests[1].messages.at(-1).content[0].is_error, true);

    assistantClient.make = () => ({ beta: { messages: { create: async () => { throw new Error("overloaded"); } } } });
    const r = await chat([{ role: "user", text: "how are we doing" }]);
    assert.equal(r.via, "rules");
    assert.equal(r.error, "overloaded");
  });
});

describe("review", () => {
  it("stores Claude's findings, drops lead ids it made up, and replaces them on the next review", async () => {
    env.ANTHROPIC_API_KEY = "test";
    const id = seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1]]);
    const finding = (title: string, lead_ids: string[]) => ({ kind: "pattern", severity: "medium", title, detail: "d", suggestion: "s", lead_ids });
    const requests = fakeClaude([
      { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ insights: [finding("Price objections repeat", [id, "lead_made_up"])] }) }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ insights: [finding("Evening replies book more", [])] }) }] },
    ]);
    assert.deepEqual(await review("asked"), { added: 1 });
    assert.equal(requests[0].output_config.format.type, "json_schema");
    const first = insights.open().find((i) => i.source === "claude")!;
    assert.equal(first.key, "ai:pattern:price-objections-repeat");
    assert.deepEqual(first.lead_ids, [id]);

    await review("asked");
    assert.deepEqual(insights.open().filter((i) => i.source === "claude").map((i) => i.title), ["Evening replies book more"]);
  });

  it("does nothing without an API key", async () => {
    assert.equal(await review("asked"), null);
  });
});

describe("routes", () => {
  const ask = (text: string, headers: Record<string, string> = {}) =>
    app.request("/assistant/chat", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ messages: [{ role: "user", text }] }) });

  it("are open in showcase mode", async () => {
    const res = await app.request("/assistant/briefing");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.snapshot.total_leads, 0);
    assert.equal((await ask("hi")).status, 200);
  });

  it("in live mode, don't exist without ASSISTANT_TOKEN and need it when set", async () => {
    env.MODE = "live";
    assert.equal((await app.request("/assistant/briefing")).status, 404);
    env.ASSISTANT_TOKEN = "s3cret-token";
    assert.equal((await app.request("/assistant/briefing")).status, 401);
    assert.equal((await ask("hi", { authorization: "Bearer wrong" })).status, 401);
    assert.equal((await ask("hi", { authorization: "Bearer s3cret-token" })).status, 200);
  });

  it("reject a conversation that doesn't end with a question, and limit how fast questions come", async () => {
    const bad = await app.request("/assistant/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "assistant", text: "hi" }] }) });
    assert.equal(bad.status, 400);
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await ask("hi")).status;
    assert.equal(last, 429);
  });

  it("dismiss an open insight", async () => {
    seed("instagram", [["OUTREACH_SENT", 0], ["REPLIED", 1], ["CALL_BOOKED", 2], ["CUSTOMER", 3]]);
    setClock(at(80));
    await app.request("/assistant/briefing");
    assert.equal((await app.request("/assistant/insights/stuck:CUSTOMER/dismiss", { method: "POST" })).status, 200);
    assert.equal((await app.request("/assistant/insights/stuck:CUSTOMER/dismiss", { method: "POST" })).status, 404);
  });
});
