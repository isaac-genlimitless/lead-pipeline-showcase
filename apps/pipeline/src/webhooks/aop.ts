// PLACEHOLDER — replaced by its feature branch.
import { Hono } from "hono";
const app = new Hono();
app.post("/", (c) => c.json({ error: "not implemented" }, 501));
export default app;
