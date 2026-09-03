import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const TOKEN = "c3ks-o-CYDsSe5e3jyQVOySn7ltbj21rHVP5nUyv9I8";
const SESSIONS = [
  { id: "e85af0e1-b630-4c27-aeee-b9bc671ee32a", port: 56534, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-23-07-50/e85af0e1-b630-4c27-aeee-b9bc671ee32a.jsonl" },
  { id: "f9ea23ae-9686-453b-9e9c-5cd025ec5199", port: 19101, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-46-27/f9ea23ae-9686-453b-9e9c-5cd025ec5199.jsonl" },
  { id: "503993bc-e398-4cc9-9ded-b139f3a83600", port: 19102, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-26-28/503993bc-e398-4cc9-9ded-b139f3a83600.jsonl" },
  { id: "4b3d6129-c85e-4aa6-98e4-224d719f2b96", port: 19103, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-23-53/4b3d6129-c85e-4aa6-98e4-224d719f2b96.jsonl" },
  { id: "4a9603cb-3bde-422b-9bff-944306f731b0", port: 19104, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-18-53/4a9603cb-3bde-422b-9bff-944306f731b0.jsonl" },
];

const marker = `openboss legacy all ${Date.now()}`;
const text = `这是一条 OpenBoss legacy 全量自测 ${marker}`;

let ok = 0;
for (const s of SESSIONS) {
  process.stdout.write(`[${s.id.slice(0, 8)}] -> :${s.port} `);
  try {
    const resp = await fetch(`http://127.0.0.1:${s.port}/api/v1/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CodeBuddy-Request": "1", "Authorization": `Bearer ${TOKEN}` },
      body: JSON.stringify({
        id: randomUUID(), type: "message",
        source: { platform: "generic", sender: { id: "boss", name: "OpenBoss" }, conversation: { id: s.id, type: "direct" } },
        payload: { text },
      }),
    });
    const b = await resp.text();
    if (resp.status !== 202) { console.log(`ERR ${resp.status} ${b.slice(0,120)}`); continue; }
    const deadline = Date.now() + 90_000;
    let landed = false;
    while (Date.now() < deadline) {
      try { if (readFileSync(s.t, "utf8").includes(marker)) { landed = true; break; } } catch { }
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log(landed ? "✔ 落盘" : "✘ 90s 未落盘");
    if (landed) ok++;
  } catch (e) {
    console.log(`ERR ${e instanceof Error ? e.message : String(e)}`);
  }
}
console.log(`\n结果: ${ok}/${SESSIONS.length} 成功`);
