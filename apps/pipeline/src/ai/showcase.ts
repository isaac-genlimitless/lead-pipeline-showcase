// Deterministic stand-ins for the two agents. They run when no ANTHROPIC_API_KEY is set (the public
// demo) and as the safety net when a live call fails, so the pipeline never depends on the network.
import type { Message } from "../core/leads";
import type { ReplyContext } from "./context";
import { Contact, IntakeProfile, ReplyDraft, type Turn } from "./schemas";

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE = /(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}/;

/** Pull an email and a US phone (normalised to +1XXXXXXXXXX) out of free text. */
export function extractContact(text: string): Contact {
  const contact: Contact = {};
  const email = text.match(EMAIL)?.[0];
  if (email) contact.email = email;
  // Cut the email out first so digits inside it can't be mistaken for a phone number.
  const digits = text.replace(EMAIL, " ").match(PHONE)?.[0].replace(/\D/g, "");
  if (digits?.length === 10) contact.phone = `+1${digits}`;
  else if (digits?.length === 11 && digits.startsWith("1")) contact.phone = `+${digits}`;
  // Only keep what the schema accepts.
  const checked = Contact.safeParse(contact);
  return checked.success ? checked.data : {};
}

// Lower-cased, with curly apostrophes made straight so "I’ll" matches like "I'll".
const has = (text: string, re: RegExp) => re.test(text.toLowerCase().replace(/[‘’]/g, "'"));
// Threats and accusations, not the words on their own: "I'm a family law attorney" or "Sue here"
// is a prospect, "my attorney will be in touch" or "I'll sue you" is for a person to handle.
const SENSITIVE = new RegExp([
  String.raw`\b(my|our) (lawyers?|attorneys?|legal team|solicitors?)\b`,
  String.raw`\b(lawsuit|legal action|cease and desist)\b`,
  String.raw`\b(see|take) you (in|to) court\b`,
  String.raw`\b(i'?ll|we'?ll|will|going to|gonna) sue\b`,
  String.raw`\b(sue|suing) (you|your|this)\b`,
  String.raw`\breport(ing|ed)? (you|your|this|it)\b`,
  String.raw`\b(spam|spamming|spammers?|scam|scams|scammers?|scamming)\b`,
].join("|"));
const UNSUBSCRIBE = /\b(stop|unsubscribe|remove me|not interested|opt out)\b/;
const NOT_NOW = /\b(later|not now|busy|next month|bad time)\b/;
const POSITIVE = /\b(yes|yeah|sure|interested|sounds good|tell me more|love to|let'?s)\b/;

/** Rule-based setter: reads the latest prospect message and answers the way the live prompt would. */
export function showcaseReply(thread: Message[], ctx: ReplyContext): ReplyDraft {
  const latest = [...thread].reverse().find((m) => m.role === "prospect")?.text ?? "";
  const contact = extractContact(latest);
  const hasContact = Boolean(contact.email || contact.phone);
  // Details we already hold (from the CRM or an earlier reply) are never asked for again.
  const onFile = Boolean(ctx.lead?.email || ctx.lead?.phone);
  const firstName = ctx.lead?.first_name ?? ctx.first_name;
  const name = firstName ? `, ${firstName}` : "";

  if (has(latest, SENSITIVE)) {
    return ReplyDraft.parse({
      message: "Thanks for letting us know. I'm passing this to a teammate who will follow up with you personally.",
      intent: has(latest, UNSUBSCRIBE) ? "unsubscribe" : "question",
      handoff_to_human: true,
    });
  }
  if (has(latest, UNSUBSCRIBE)) {
    // Opting out also means we keep none of the details they wrote.
    return ReplyDraft.parse({
      message: "No problem at all, I've taken you off our list. Sorry for the bother and all the best!",
      intent: "unsubscribe",
      handoff_to_human: false,
    });
  }
  if (has(latest, NOT_NOW)) {
    return ReplyDraft.parse({
      message: `Totally understand${name}. I'll leave it with you, and if the timing gets better just message me here and we'll pick it up.`,
      intent: "not_now",
      contact: hasContact ? contact : undefined,
      handoff_to_human: false,
    });
  }
  if (hasContact) {
    return ReplyDraft.parse({
      message: `Thank you${name}, that's everything I need. Here's the link to grab a time: ${ctx.booking_url}`,
      intent: "interested",
      contact,
      handoff_to_human: false,
    });
  }
  if (onFile && !has(latest, POSITIVE) && latest.includes("?")) {
    return ReplyDraft.parse({
      message: `Good question${name}. The team walks you through exactly how it would work for you on a short call. Here's the link to grab a time: ${ctx.booking_url}`,
      intent: "question",
      handoff_to_human: false,
    });
  }
  if (onFile) {
    return ReplyDraft.parse({
      message: `Great to hear${name}! Here's the link to grab a time that suits you: ${ctx.booking_url}`,
      intent: "interested",
      handoff_to_human: false,
    });
  }
  if (!has(latest, POSITIVE) && latest.includes("?")) {
    return ReplyDraft.parse({
      message: `Good question${name}. Our team sets up the whole lead flow for you, from first message to a booked call. What's the best email to send the details to?`,
      intent: "question",
      handoff_to_human: false,
    });
  }
  return ReplyDraft.parse({
    message: `Great to hear${name}! What's the best email and phone number to send you a booking link?`,
    intent: "interested",
    handoff_to_human: false,
  });
}

// --- Intake -----------------------------------------------------------------------------------

type Field = "business_name" | "niche" | "offer" | "ideal_customer" | "monthly_lead_goal" | "brand_tone" | "must_avoid";

// Checked in order: the first pattern that matches the bot's question decides which field the
// answer belongs to. "offer" must precede "ideal" because questions like "what do you offer your
// ideal clients" mention both.
const QUESTION_FIELDS: [Field, RegExp][] = [
  ["business_name", /business name|company name|name of your (business|company)|what.*called/],
  ["niche", /niche|industry/],
  ["monthly_lead_goal", /leads?.*(month|goal)|per month|goal/],
  ["brand_tone", /tone|voice/],
  ["must_avoid", /avoid|never|off.?limits|steer clear/],
  ["offer", /offer|sell|service/],
  ["ideal_customer", /ideal|target|who (do|are) you/],
];

const TONES: [IntakeProfile["brand_tone"], RegExp][] = [
  ["premium", /premium|luxury|upscale|high.?end|polished|professional/],
  ["direct", /direct|straight|blunt|no.?nonsense|to the point/],
  ["playful", /playful|fun|witty|humou?r|cheeky/],
];

const parseTone = (text: string): IntakeProfile["brand_tone"] =>
  TONES.find(([, re]) => re.test(text.toLowerCase()))?.[0] ?? "friendly";

const WORD_VALUES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const WORD_SCALES: Record<string, number> = { dozen: 12, hundred: 100, thousand: 1000 };
const isValue = (w?: string) => w !== undefined && Object.hasOwn(WORD_VALUES, w);
const isScale = (w?: string) => w !== undefined && Object.hasOwn(WORD_SCALES, w);

/**
 * The first number written in words and where it starts: "maybe fifty" → 50, "two hundred and
 * fifty" → 250, "a hundred" → 100, "two dozen" → 24. A lone "one" is skipped: "no one knows yet"
 * is not a goal of 1 lead.
 */
function wordNumber(text: string): { value: number; index: number } | null {
  const words = [...text.matchAll(/[a-z]+/g)];
  for (let i = 0; i < words.length; i++) {
    const first = words[i][0];
    const article = (first === "a" || first === "an") && isScale(words[i + 1]?.[0]);
    if (!isValue(first) && !article) continue;
    let total = 0, current = 0, scaled = false, j = article ? i + 1 : i;
    for (; j < words.length; j++) {
      const w = words[j][0];
      if (isValue(w)) current += WORD_VALUES[w];
      else if (isScale(w)) {
        current = (current || 1) * WORD_SCALES[w]; scaled = true;
        if (WORD_SCALES[w] >= 1000) { total += current; current = 0; }
      } else if (w === "and" && isScale(words[j - 1]?.[0]) && isValue(words[j + 1]?.[0])) continue;
      else break;
    }
    const value = total + current;
    if (value >= 2 || scaled) return { value, index: words[i].index! };
    i = j - 1;
  }
  return null;
}

/** Leads per month from a free-text answer: "About 1,200", "2k", "maybe fifty". 0 when there is no number. */
const parseGoal = (text: string) => {
  const t = text.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1");
  const d = /(\d+(?:\.\d+)?)\s*(k)?\b/.exec(t);
  const digits = d ? { value: Math.round(Number(d[1]) * (d[2] ? 1000 : 1)), index: d.index } : null;
  const words = wordNumber(t);
  const first = [digits, words].filter((x) => x !== null).sort((a, b) => a.index - b.index)[0];
  return first?.value ?? 0;
};

// Commas separate items; "and" only does when there are no commas, so "before and after photos"
// stays one item. Leading verbs ("avoid", "don't say") are dropped, but not a bare "no": in
// "no pain no gain" it is part of the phrase the customer wants kept out.
const parseAvoid = (text: string) =>
  text
    .split(/[,;]\s*(?:and\s+)?/i)
    .flatMap((part, _, parts) => (parts.length === 1 ? part.split(/\s+and\s+/i) : part))
    .map((s) => s.trim().replace(/^(please\s+)?(avoid|never|don'?t (mention|say|use))\s+/i, "").replace(/^["']|["'.!]+$/g, ""))
    .filter((s) => s && !/^(nothing|none|n\/a)$/i.test(s));

/** Map each customer answer to a profile field using the bot question just before it. */
export function showcaseIntake(transcript: Turn[]): IntakeProfile {
  const answers: Partial<Record<Field, string>> = {};
  transcript.forEach((turn, i) => {
    if (turn.role !== "customer") return;
    const question = [...transcript.slice(0, i)].reverse().find((t) => t.role === "bot")?.text.toLowerCase() ?? "";
    const field = QUESTION_FIELDS.find(([, re]) => re.test(question))?.[0];
    if (field && !(field in answers)) answers[field] = turn.text.trim();
  });

  if (!answers.business_name) throw new Error("Intake transcript has no business name: no answer followed a question about it");

  return IntakeProfile.parse({
    business_name: answers.business_name,
    niche: answers.niche,
    offer: answers.offer,
    ideal_customer: answers.ideal_customer,
    monthly_lead_goal: parseGoal(answers.monthly_lead_goal ?? ""),
    brand_tone: parseTone(answers.brand_tone ?? ""),
    must_avoid: parseAvoid(answers.must_avoid ?? ""),
  });
}
