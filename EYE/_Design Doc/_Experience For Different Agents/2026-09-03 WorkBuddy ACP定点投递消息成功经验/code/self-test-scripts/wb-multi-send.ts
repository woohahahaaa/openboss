import { HttpWorkBuddyAdapter } from "/Users/Agent/Desktop/vcfiles/wogo/EYE/workbuddy/src/workbuddy.ts";
import { readFileSync } from "node:fs";

const TOKEN = "gHa4Z3F-Is7Jby8VsMzbbdJ0AfeQ-m0GR-l_EV6_EgU";
const LIST = [
  { id: "e85af0e1-b630-4c27-aeee-b9bc671ee32a", port: 19201, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-23-07-50/e85af0e1-b630-4c27-aeee-b9bc671ee32a.jsonl", label: "e85af0e1" },
  { id: "f9ea23ae-9686-453b-9e9c-5cd025ec5199", port: 19202, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-46-27/f9ea23ae-9686-453b-9e9c-5cd025ec5199.jsonl", label: "f9ea23ae" },
  { id: "503993bc-e398-4cc9-9ded-b139f3a83600", port: 19203, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-26-28/503993bc-e398-4cc9-9ded-b139f3a83600.jsonl", label: "503993bc" },
  { id: "4b3d6129-c85e-4aa6-98e4-224d719f2b96", port: 19204, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-23-53/4b3d6129-c85e-4aa6-98e4-224d719f2b96.jsonl", label: "4b3d6129" },
  { id: "4a9603cb-3bde-422b-9bff-944306f731b0", port: 19205, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-18-53/4a9603cb-3bde-422b-9bff-944306f731b0.jsonl", label: "4a9603cb" },
];

let ok = 0;
for (const s of LIST) {
  const marker = `OpenBoss 多会话发送验证 ${Date.now()} ${s.label}`;
  process.stdout.write(`[${s.label}] -> :${s.port} `);
  try {
    const adapter = new HttpWorkBuddyAdapter({ baseUrl: `http://127.0.0.1:${s.port}`, authToken: TOKEN, timeoutMs: 30000 });
    const accepted = await adapter.promptAsync(s.id, [{ type: "text", text: marker }]);
    if (!accepted) { console.log("✘ 未接受"); continue; }
    const deadline = Date.now() + 90000;
    let landed = false;
    while (Date.now() < deadline) {
      try { if (readFileSync(s.t, "utf8").includes(marker)) { landed = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log(landed ? "✔ 落盘" : "✘ 90s 未落盘");
    if (landed) ok++;
  } catch (e) {
    console.log(`ERR ${e instanceof Error ? e.message : String(e)}`);
  }
}
console.log(`\n结果: ${ok}/${LIST.length} session 落盘成功`);
