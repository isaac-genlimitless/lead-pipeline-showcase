// npm run demo            → replays one lead's journey and prints every event
// npm run demo -- --serve → same, slowly, with the HTTP server up so the showcase page
//                           can watch it live (open the page with ?api=http://localhost:8787)
import { serve } from "@hono/node-server";
import { env } from "../src/config";
import { subscribe } from "../src/lib/events";
import { outbox } from "../src/lib/outbound";
import { app } from "../src/server";
import { chat, startAssistant } from "../src/assistant";
import { runStory } from "./story";

const live = process.argv.includes("--serve");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const COLOR = { in: 36, out: 33, ai: 35, state: 32, job: 90, insight: 31 } as const;
const fmt = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });

subscribe((e) => {
  console.log(`  \x1b[90m${fmt(e.at)}\x1b[0m  \x1b[${COLOR[e.dir]}m${e.dir.padEnd(5)} ${e.source.padEnd(10)}\x1b[0m ${e.summary}`);
});

if (live) {
  startAssistant();
  serve({ fetch: app.fetch, port: env.PORT });
  console.log(`Pipeline on http://localhost:${env.PORT}. Open the showcase with ?api=http://localhost:${env.PORT}`);
  await sleep(4000);
}

const lead = await runStory(async (step, i) => {
  console.log(`\n\x1b[1m${i + 1}. ${step.label}\x1b[0m`);
  if (live) await sleep(2500);
});

const emails = outbox("crm").filter((o) => o.event === "email.send").map((o) => o.data.template);
const texts = outbox("sms").map((o) => o.template);
console.log(`\n\x1b[1mDone.\x1b[0m ${lead.handle} is ${lead.stage}.`);
const sequences = outbox("crm").filter((o) => o.event.startsWith("sequence."))
  .map((o) => o.event === "sequence.start" ? `start ${o.data.sequence}` : `cancel ${o.data.sequences === "all" ? "all" : o.data.sequences.join(" + ")}`);
console.log(`Emails sent now: ${emails.join(", ")}`);
console.log(`CRM sequences:   ${sequences.join(", ")}`);
console.log(`Texts sent now:  ${texts.join(", ")}`);
console.log(`DMs sent:        ${outbox("aop").length}`);

const question = "How is the pipeline doing, and what should we work on?";
const { answer, via } = await chat([{ role: "user", text: question }]);
console.log(`\n\x1b[1mAsk the assistant:\x1b[0m ${question}\n\x1b[90m(${via})\x1b[0m\n${answer}`);
if (!live) process.exit(0);
