import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const TOKEN = "c3ks-o-CYDsSe5e3jyQVOySn7ltbj21rHVP5nUyv9I8";
const marker = `openboss legacy real ${Date.now()}`;
const text = `这是一条对真实会话的 OpenBoss legacy 自测 ${marker}`;
const session = { id: "e85af0e1-b630-4c27-aeee-b9bc671ee32a", port: 56534, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-23-07-50/e85af0e1-b630-4c27-aeee-b9bc671ee32a.jsonl" };

const resp = await fetch(`http://127.0.0.1:${session.port}/api/v1/runs`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-CodeBuddy-Request": "1", "Authorization": `Bearer ${TOKEN}` },
  body: JSON.stringify({
    id: randomUUID(),
    type: "message",
    source: { platform: "generic", sender: { id: "boss", name: "OpenBoss" }, conversation: { id: session.id, type: "direct" } },
    payload: { text },
  }),
});
console.log(`status=${resp.status} body=${(await resp.text()).slice(0, 200)}`);

const deadline = Date.now() + 90_000;
let landed = false;
while (Date.now() < deadline) {
  try { if (readFileSync(session.t, "utf8").includes(marker)) { landed = true; break; } } catch { }
  await new Promise((r) => setTimeout(r, 2000));
}
console.log(`transcript(${session.id.slice(0, 8)}): ${landed ? "✔ 消息已落盘为 user message" : "✘ 90s 未落盘"}`);
