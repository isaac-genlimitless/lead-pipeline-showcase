// The assistant widget is pasted into both static pages (they're single files with no build step).
// This keeps the two copies identical.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const block = (page: string) => {
  const html = readFileSync(new URL(`../../${page}/index.html`, import.meta.url), "utf8");
  const start = html.indexOf("<!-- assistant-widget:start"), end = html.indexOf("<!-- assistant-widget:end -->");
  assert.ok(start >= 0 && end > start, `${page} has the assistant widget`);
  return html.slice(start, end);
};

test("the showcase page and the builder carry the same assistant widget", () => {
  assert.equal(block("showcase"), block("builder"));
});
