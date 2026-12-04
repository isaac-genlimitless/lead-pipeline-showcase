# Showcase page

`index.html` is a single static file (no build step) that maps every connection in the sales pipeline: seven platforms around one core. Click a block or a journey step to see what it does, an example payload and the code behind it. **Play the flow** replays one lead's path from cold DM to onboarded customer.

## Open it

- Online: https://isaac-genlimitless.github.io/lead-pipeline-showcase/ (GitHub Pages serves the repo from `main`).
- Locally: open `apps/showcase/index.html` in a browser, or run `npx serve apps/showcase`.

## Live mode

Live mode replaces the scripted flow with real events from a pipeline running on your machine.

1. Start the pipeline: `cd apps/pipeline && npm run dev` (listens on `http://localhost:8787`).
2. In the page's controls bar, keep the prefilled URL (or enter another) and press **Connect**. The pill goes `Connecting` then `Live`.
3. Send the pipeline webhooks. Each event it emits (`GET /events`, Server-Sent Events) is added to the event log, animated on the matching connection, and, for stage changes, updates the stage list in the core block.

The **chat button in the bottom-right corner** opens the pipeline assistant: ask it anything, and see what it noticed (challenges, patterns, suggestions). Connecting live mode connects it too; new problems pop up next to the button as the pipeline announces them. A pipeline in live mode asks for its `ASSISTANT_TOKEN`. Not connected, it shows example insights and answers. The builder has the same button in the corner of its canvas.

Press **Disconnect** to return to the scripted mode. Link straight into live mode with `index.html?api=http://localhost:8787`, which connects on load.

If the pill shows `Disconnected`, the pipeline is not running or the URL is wrong. An https page (such as the GitHub Pages one) can connect to `http://localhost` but browsers block other plain-http addresses.
