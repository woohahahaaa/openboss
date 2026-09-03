import { HttpWorkBuddyAdapter } from "/Users/Agent/Desktop/vcfiles/wogo/EYE/workbuddy/src/workbuddy.ts";
import { readFileSync } from "node:fs";

const id = "e85af0e1-b630-4c27-aeee-b9bc671ee32a";
const t = "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-23-07-50/e85af0e1-b630-4c27-aeee-b9bc671ee32a.jsonl";
const marker = `你的消息重新发送验证 ${Date.now()}`;

const adapter = new HttpWorkBuddyAdapter({
  baseUrl: "http://127.0.0.1:19201",
  authToken: "gHa4Z3F-Is7Jby8VsMzbbdJ0AfeQ-m0GR-l_EV6_EgU",
  timeoutMs: 30000,
});
console.log("发送:", marker);
const ok = await adapter.promptAsync(id, [{ type: "text", text: marker }]);
console.log("promptAsync accepted:", ok);

const deadline = Date.now() + 90000;
let landed = false;
while (Date.now() < deadline) {
  try { if (readFileSync(t, "utf8").includes(marker)) { landed = true; break; } } catch {}
  await new Promise((r) => setTimeout(r, 2000));
}
console.log(landed ? "✔ 消息已落盘为 user message" : "✘ 90s 未落盘");
