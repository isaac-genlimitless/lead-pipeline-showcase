// Customer-facing pages: the onboarding chat and the "what happens next" page.
// Server-rendered with hono/jsx; the only client code is a small inline script for the chat.
import { Hono } from "hono";
import { raw } from "hono/html";
import type { FC, PropsWithChildren } from "hono/jsx";
import { z } from "zod";
import { IntakeProfile } from "../ai";
import { leads } from "../core/leads";
import { readOnboardingToken } from "../lib/tokens";
import { getJob, getJobByLead } from "../provision";
import { OnboardingError, TranscriptSchema, completeOnboarding } from "./complete";
import { QUESTIONS } from "./questions";

export const onboardingPages = new Hono();

const CompleteBody = z.object({ transcript: TranscriptSchema });

onboardingPages.get("/onboard/:token", (c) => {
  const token = c.req.param("token");
  const lead = leads.findById(readOnboardingToken(token) ?? "");
  if (!lead) return c.html(<Notice title="Link not found">This onboarding link is not valid. Check the link in your welcome email.</Notice>, 404);

  if (lead.stage === "ONBOARDED") {
    const job = getJobByLead(lead.id);
    if (job) return c.redirect(`/welcome/${job.id}`);
  }
  if (lead.stage !== "CUSTOMER") {
    return c.html(<Notice title="Not ready yet">Onboarding opens once your payment is confirmed. Please try again in a moment.</Notice>, 409);
  }
  return c.html(<Chat token={token} firstName={lead.first_name} />);
});

// The browser can't hold a secret, so this call is authenticated by the signed token in the URL.
onboardingPages.post("/onboard/:token/complete", async (c) => {
  const leadId = readOnboardingToken(c.req.param("token"));
  if (!leadId) return c.json({ error: "invalid token" }, 404);

  const body = CompleteBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid body" }, 400);

  try {
    const { nextUrl } = await completeOnboarding(leadId, body.data.transcript);
    return c.json({ next: nextUrl });
  } catch (e) {
    if (e instanceof OnboardingError) return c.json({ error: e.message }, e.status);
    throw e;
  }
});

onboardingPages.get("/welcome/:jobId", (c) => {
  const job = getJob(c.req.param("jobId"));
  const lead = job && leads.findById(job.lead_id);
  const profile = IntakeProfile.safeParse(lead && lead.business);
  if (!job || !lead || !profile.success) return c.html(<Notice title="Page not found">We could not find that page.</Notice>, 404);
  return c.html(<Welcome firstName={lead.first_name} profile={profile.data} jobId={job.id} status={job.status} />);
});

// ---------------------------------------------------------------------------------------
// Views

const Layout: FC<PropsWithChildren<{ title: string }>> = ({ title, children }) => (
  <>
    {raw("<!DOCTYPE html>")}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{title}</title>
        <style dangerouslySetInnerHTML={{ __html: CSS }} />
      </head>
      <body>
        <main>{children}</main>
      </body>
    </html>
  </>
);

const Notice: FC<PropsWithChildren<{ title: string }>> = ({ title, children }) => (
  <Layout title={title}>
    <h1>{title}</h1>
    <p class="muted">{children}</p>
  </Layout>
);

const Chat: FC<{ token: string; firstName: string | null }> = ({ token, firstName }) => {
  // Data reaches the script as JSON in an inert script tag, never spliced into code.
  // "<" is escaped so no value can close the tag early.
  const data = JSON.stringify({ questions: QUESTIONS, completeUrl: `/onboard/${token}/complete` }).replace(/</g, "\\u003c");
  return (
    <Layout title="Let's set up your account">
      <header>
        <h1>Let's set up your account</h1>
        <p class="muted"><span id="count">Question 1 of {QUESTIONS.length}</span></p>
        <div class="bar" aria-hidden="true"><span id="bar" style={`width:${(100 / QUESTIONS.length).toFixed(1)}%`} /></div>
      </header>
      <div id="log" class="log" role="log" aria-live="polite">
        <div class="bubble bot">Hi {firstName ?? "there"}, thanks for joining. I have {QUESTIONS.length} quick questions so we can set up your account. It takes about three minutes.</div>
        <div class="bubble bot">{QUESTIONS[0]}</div>
      </div>
      <p id="status" class="muted" role="status" />
      <form id="form" class="composer">
        <label for="answer" class="sr">Your answer</label>
        <textarea id="answer" rows={2} maxlength={1000} required placeholder="Type your answer" autofocus />
        <button type="submit" id="send">Send</button>
        <button type="button" id="retry" hidden>Try again</button>
      </form>
      <noscript><p class="muted">This chat needs JavaScript. Please turn it on and reload.</p></noscript>
      <script type="application/json" id="chat-data" dangerouslySetInnerHTML={{ __html: data }} />
      <script dangerouslySetInnerHTML={{ __html: CHAT_JS }} />
    </Layout>
  );
};

const Welcome: FC<{ firstName: string | null; profile: IntakeProfile; jobId: string; status: string }> = ({ firstName, profile, jobId, status }) => (
  <Layout title="You're all set">
    <h1>You're all set, {firstName ?? "friend"}.</h1>
    <p class="lead">Here's what happens next.</p>
    <ol class="steps">
      <li><strong>Your account is being created.</strong> This starts automatically, nothing more for you to do.</li>
      <li><strong>We set it up for {profile.business_name}.</strong> Your offer, ideal customer and brand tone are loaded in.</li>
      <li><strong>Your login link arrives by email within the hour.</strong></li>
    </ol>

    <h2>What we captured</h2>
    <dl class="details">
      <dt>Business</dt><dd>{profile.business_name}</dd>
      <dt>Niche</dt><dd>{profile.niche}</dd>
      <dt>Main offer</dt><dd>{profile.offer}</dd>
      <dt>Ideal customer</dt><dd>{profile.ideal_customer}</dd>
      <dt>New leads per month</dt><dd>{profile.monthly_lead_goal}</dd>
      <dt>Brand tone</dt><dd>{profile.brand_tone}</dd>
      <dt>Avoid</dt><dd>{profile.must_avoid.length ? profile.must_avoid.join(", ") : "Nothing specific"}</dd>
    </dl>

    <aside class="redacted">
      <strong>Account builder internals are redacted in this showcase.</strong>{" "}
      The real builder is a private product. This repo only shows the hand-off: job <code>{jobId}</code> is <code>{status}</code>.
    </aside>
  </Layout>
);

// ---------------------------------------------------------------------------------------
// Styling and chat script. Plain strings so they ship inline, with no external requests.

const CSS = `
:root{--bg:#f7f8f7;--surface:#fff;--text:#1d2524;--muted:#5b6866;--line:#d9dfdd;--teal:#0a7c77;--on-teal:#fff;--amber:#b35f06;--amber-bg:#fdf3e6}
@media (prefers-color-scheme:dark){:root{--bg:#121918;--surface:#1b2423;--text:#e8eeed;--muted:#a3b0ae;--line:#33403e;--teal:#3cc3b9;--on-teal:#0b1a19;--amber:#f2a24c;--amber-bg:#2a2013}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:640px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 4px}
h2{font-size:1.1rem;margin:32px 0 8px}
.muted{color:var(--muted);margin:4px 0}
.lead{font-size:1.1rem;margin:0 0 20px}
.bar{height:6px;border-radius:3px;background:var(--line);margin:12px 0 20px;overflow:hidden}
.bar span{display:block;height:100%;background:var(--teal);transition:width .3s}
.log{display:flex;flex-direction:column;gap:10px;margin-bottom:16px}
.bubble{max-width:85%;padding:10px 14px;border-radius:16px;overflow-wrap:anywhere;white-space:pre-wrap}
.bubble.bot{align-self:flex-start;background:var(--surface);border:1px solid var(--line);border-bottom-left-radius:4px}
.bubble.customer{align-self:flex-end;background:var(--teal);color:var(--on-teal);border-bottom-right-radius:4px}
.composer{display:flex;gap:8px;align-items:flex-end}
.composer textarea{flex:1;min-width:0;font:inherit;color:inherit;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:10px 12px;resize:none}
button{font:inherit;font-weight:600;color:var(--on-teal);background:var(--teal);border:0;border-radius:12px;padding:10px 18px;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
:focus-visible{outline:3px solid var(--amber);outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.steps{padding-left:0;list-style:none;counter-reset:s;margin:0}
.steps li{counter-increment:s;position:relative;padding:0 0 16px 44px}
.steps li::before{content:counter(s);position:absolute;left:0;top:0;width:30px;height:30px;border-radius:50%;background:var(--teal);color:var(--on-teal);display:grid;place-items:center;font-weight:700}
.details{display:grid;grid-template-columns:minmax(110px,max-content) 1fr;gap:6px 16px;margin:0;padding:16px;background:var(--surface);border:1px solid var(--line);border-radius:12px}
.details dt{color:var(--muted)}
.details dd{margin:0;overflow-wrap:anywhere}
.redacted{margin-top:32px;padding:14px 16px;border-left:4px solid var(--amber);background:var(--amber-bg);border-radius:8px}
.redacted strong{color:var(--amber)}
code{font-size:.9em;overflow-wrap:anywhere}
@media (max-width:420px){.details{grid-template-columns:1fr}.details dd{margin-bottom:8px}}
`;

const CHAT_JS = `
(function () {
  var data = JSON.parse(document.getElementById("chat-data").textContent);
  var qs = data.questions, total = qs.length;
  var log = document.getElementById("log"), form = document.getElementById("form");
  var input = document.getElementById("answer"), send = document.getElementById("send");
  var retry = document.getElementById("retry"), status = document.getElementById("status");
  var count = document.getElementById("count"), bar = document.getElementById("bar");
  var transcript = [{ role: "bot", text: qs[0] }];
  var asked = 1;

  function bubble(role, text) {
    var el = document.createElement("div");
    el.className = "bubble " + role;
    el.textContent = text;
    log.appendChild(el);
    el.scrollIntoView({ block: "end", behavior: "smooth" });
  }
  function progress() {
    count.textContent = "Question " + asked + " of " + total;
    bar.style.width = (asked / total * 100) + "%";
  }
  function lock(on) { input.disabled = on; send.disabled = on; }

  function finish() {
    lock(true);
    retry.hidden = true;
    status.textContent = "Thanks! Setting up your account...";
    fetch(data.completeUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transcript: transcript })
    }).then(function (res) {
      return res.json().then(function (body) {
        if (!res.ok) throw new Error(body.error || "failed");
        window.location.href = body.next;
      });
    }).catch(function () {
      status.textContent = "Something went wrong on our side. Your answers are kept here, so please try again.";
      retry.hidden = false;
      retry.focus();
    });
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    bubble("customer", text);
    transcript.push({ role: "customer", text: text });
    input.value = "";
    if (asked < total) {
      bubble("bot", qs[asked]);
      transcript.push({ role: "bot", text: qs[asked] });
      asked++;
      progress();
      input.focus();
    } else {
      finish();
    }
  });
  // Enter sends, Shift+Enter makes a new line.
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
  });
  retry.addEventListener("click", finish);
})();
`;
