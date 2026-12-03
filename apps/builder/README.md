# Pipeline builder

`index.html` is a single static file (no build step): a visual editor for the whole sales pipeline. It opens with the real workflow from `apps/pipeline` already on the canvas: five triggers, two AI agents, routing, stage moves, waits and every outbound call.

## Open it

- Online: https://isaac-genlimitless.github.io/lead-pipeline-showcase/apps/builder/
- Locally: open `apps/builder/index.html` in a browser, or run `npx serve apps`.

## What you can do

- **Add, remove and connect blocks.** Drag a component from the left panel onto the canvas (or click it), then drag from a block's right-hand dot to another block. Delete, duplicate, undo and redo all work from the keyboard.
- **Edit webhooks.** Path, method, signature scheme (plain HMAC or Stripe/Calendly `t=…,v1=…`), header, secret and idempotency key. Each trigger shows a ready-to-paste `curl` command signed with the secret from Environment, which the pipeline accepts when it runs with the same secrets (`npm run dev` in `apps/pipeline`).
- **Edit JSON Schemas.** Inbound event schemas, AI output schemas and optional outbound payload schemas, validated live against the sample event or test output. "Generate from sample" writes a starting schema.
- **Edit the logic.** Router branches and filters use conditions such as `{{trigger.type}} == "message.received"` combined with `&&` and `||`. Bodies, lead fields and prompts use `{{variables}}`; the Variables list inserts them.
- **Pipeline settings.** Environment variables and the lead stages with their allowed moves (the same forward-only rules as `src/core/stages.ts`).
- **Test run.** Sends a trigger's sample event through the graph: schema check, signature, lead matching, branch decisions, stage moves and every outbound request, with the full payload in the log. Dry run records requests; Live POSTs them to the URLs in Environment from the browser (the endpoint must allow cross-origin requests).
- **Problems check.** Unconnected blocks, loops, duplicate paths, missing secrets, invalid schemas or JSON, and malformed conditions.

## Notes

- AI blocks use their **Test output** in test runs, so runs are instant and free. The real agents call the model on the server and validate the answer against the same schema.
- Work is saved in the browser's localStorage. **Workflow → Export** downloads it as JSON (secrets other than the public dev defaults are blanked); **Import** loads one back.
- The account builder is private, so it appears as a redacted hand-off block.
