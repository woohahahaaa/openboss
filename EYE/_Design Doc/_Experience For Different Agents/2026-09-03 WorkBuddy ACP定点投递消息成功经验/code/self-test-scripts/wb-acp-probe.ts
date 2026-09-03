import { HttpWorkBuddyAdapter } from "/Users/Agent/Desktop/vcfiles/wogo/EYE/workbuddy/src/workbuddy.ts";

const id = "f9ea23ae-9686-453b-9e9c-5cd025ec5199";
const t = "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-46-27/f9ea23ae-9686-453b-9e9c-5cd025ec5199.jsonl";
const marker = `openboss acp probe ${Date.now()}`;
const adapter = new HttpWorkBuddyAdapter({
  baseUrl: "http://127.0.0.1:19101",
  authToken: "c3ks-o-CYDsSe5e3jyQVOySn7ltbj21rHVP5nUyv9I8",
  timeoutMs: 30000,
});
const ok = await adapter.promptAsync(id, [{ type: "text", text: `ACP 定点测试 ${marker}` }]);
console.log("promptAsync accepted:", ok);
const { readFileSync } = await import("node:fs");
const deadline = Date.now() + 90000;
let landed = false;
while (Date.now() < deadline) {
  try { if (readFileSync(t, "utf8").includes(marker)) { landed = true; break; } } catch {}
  await new Promise((r) => setTimeout(r, 2000));
}
console.log(landed ? "✔ f9ea23ae.jsonl 落盘" : "✘ 90s 未落盘");
