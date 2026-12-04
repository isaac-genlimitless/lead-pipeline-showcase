# Pipeline builder

`index.html` is a single static file (no build step): a visual editor for the whole sales pipeline. It opens with the real workflow from `apps/pipeline` already on the canvas: five triggers, two AI agents, routing, stage moves, waits and every outbound call.

## Open it

- Online: https://isaac-genlimitless.github.io/lead-pipeline-showcase/apps/builder/
- Locally: open `apps/builder/index.html` in a browser, or run `npx serve apps`.

## What you can do

- **Add, remove and connect blocks.** Drag a component from the left panel onto the canvas (or click it), then drag from a block's right-hand dot to another block. Delete, duplicate, undo and redo all work from the keyboard.
- **Edit webhooks.** Path, method, signature scheme (plain HMAC or Stripe/Calendly `t=…,v1=…`), header, secret and idempotency key. Each trigger shows a ready-to-paste `curl` command signed with the secret from Environment, which the pipeline accepts when it runs with the same secrets (`npm run dev` in `apps/pipeline`).
- **Map fields visually.** Lead, request-body and transform blocks have a **Map fields** tab generated from the JSON Schemas: the incoming event's fields (trigger schema merged with the event it received), earlier AI steps' outputs, the lead and the environment on one side, the block's target fields on the other. Drag a field onto a target, click a target and then a field, or pick from a list; **Auto-map** matches by name, and type or format mismatches are flagged. **⤢ Wide view** shows both sides with connection lines. Mappings are saved as the same `{{variables}}` the JSON view shows.
- **Fields from a received event.** Paste an event under a trigger's **Sample event** and any new fields are added to its schema, listed under **Fields** (with where each one is used) and offered in every mapper downstream.
- **Edit JSON Schemas.** Inbound event schemas, AI output schemas and optional outbound payload schemas, validated live against the sample event or test output. "Generate from sample" writes a starting schema.
- **Edit the logic.** Router branches and filters use conditions such as `{{trigger.type}} == "message.received"` combined with `&&` and `||`. Bodies, lead fields and prompts use `{{variables}}`; the Variables list inserts them.
- **Sidebar.** A closeable panel on the right (hide it with ✕ or ⌘\\; on a phone it is a bottom bar) with five sections: **Block** edits the selected block, **Settings** holds the environment variables and the lead stages with their allowed moves (the same forward-only rules as `src/core/stages.ts`), **Test** runs the pipeline, **History** lists past runs and **Go live** has the readiness checklist.
- **Read responses.** An HTTP block can read its JSON response into `{{steps.<key>}}` for later blocks, with a **Test response** used in dry runs. The default workflow uses this for **CRM · look up contact**: before the reply drafter writes, the CRM says whether it knows the person (switch the test response between *Not in the CRM* and *Known contact* to try both paths), a known contact fills in the lead's missing details, and the drafter gets the lead, the AOP profile and the CRM record as context. A do-not-contact record goes to the team instead.
- **Test run.** Sends a trigger's sample event through the graph: schema check, signature, lead matching, branch decisions, stage moves and every outbound request. The result reads as a short story about the lead (“Dana replied on Instagram”, “AI wrote a reply to Dana”, “Scheduled 3 messages for Dana”); click any step for the exact payload and JSON. Routing and sync steps are hidden unless you tick **Show every step**. Dry run records requests; Live POSTs them to the URLs in Environment from the browser (the endpoint must allow cross-origin requests).
- **History.** The last 25 runs are kept in this browser, newest first, each openable as the same story with a **Run this again** button.
- **Go live.** The dry run / live switch, a checklist (no problems, a public address, outbound URLs set, real secrets, a passing test run), every webhook address with a Copy button, and the exports.
- **Problems check.** Unconnected blocks, loops, duplicate paths, missing secrets, invalid schemas or JSON, and malformed conditions.

## Notes

- AI blocks use their **Test output** in test runs, so runs are instant and free. The real agents call the model on the server and validate the answer against the same schema.
- Work is saved in the browser's localStorage. **Workflow → Export** downloads it as JSON (secrets other than the public dev defaults are blanked); **Import** loads one back.
- The account builder is private, so it appears as a redacted hand-off block.
