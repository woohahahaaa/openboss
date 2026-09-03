import { HttpWorkBuddyAdapter } from "/Users/Agent/Desktop/vcfiles/wogo/EYE/workbuddy/src/workbuddy.ts";
import { readFileSync } from "node:fs";

const id = "e85af0e1-b630-4c27-aeee-b9bc671ee32a";
const t = "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-23-07-50/e85af0e1-b630-4c27-aeee-b9bc671ee32a.jsonl";
const marker = `openboss FINAL ${Date.now()}`;

const adapter = new HttpWorkBuddyAdapter({
  baseUrl: "http://127.0.0.1:8321",
  authToken: "unused-in-auth-none-mode",
  timeoutMs: 30000,
});
const before = readFileSync(t, "utf8").length;
const ok = await adapter.promptAsync(id, [{ type: "text", text: `这是最终端到端验证 ${marker}` }]);
console.log("promptAsync accepted:", ok);

const deadline = Date.now() + 90000;
let landed = false;
while (Date.now() < deadline) {
  try { if (readFileSync(t, "utf8").includes(marker)) { landed = true; break; } } catch {}
  await new Promise((r) => setTimeout(r, 2000));
}
const after = readFileSync(t, "utf8").length;
console.log(`transcript: ${landed ? "✔ 消息已作为 user message 落盘" : "✘ 90s 未落盘"}`);
console.log(`transcript 大小变化: ${before} -> ${after} 字节`);
