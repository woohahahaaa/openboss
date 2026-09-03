import { readFileSync } from "node:fs";

const bridge = JSON.parse(readFileSync(`${process.env.HOME}/.workbuddy/openboss-eye-bridge.json`, "utf8"));
const text = process.argv[2] ?? "CCC";
const sessions = [
  ["OpenBoss 测试提示", "aa875a15-93e3-4024-a3f4-80e28bf76837"],
  ["提及星期四", "b0377dc7-ebf6-4a4a-aa14-ced468ecab76"],
  ["日常问候", "e85af0e1-b630-4c27-aeee-b9bc671ee32a"],
];

for (const [title, sessionId] of sessions) {
  const response = await fetch(`http://127.0.0.1:${bridge.port}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bridge.token}` },
    body: JSON.stringify({ sessionId, text }),
  });
  console.log(`${title}: ${response.status} ${await response.text()}`);
}
