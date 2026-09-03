import { HttpWorkBuddyAdapter } from "/Users/Agent/Desktop/vcfiles/wogo/EYE/workbuddy/src/workbuddy.ts";
import { readFileSync } from "node:fs";

const LIST = [
  { id: "e85af0e1-b630-4c27-aeee-b9bc671ee32a", port: 56534, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-23-07-50/e85af0e1-b630-4c27-aeee-b9bc671ee32a.jsonl" },
  { id: "4b3d6129-c85e-4aa6-98e4-224d719f2b96", port: 19103, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-23-53/4b3d6129-c85e-4aa6-98e4-224d719f2b96.jsonl" },
  { id: "4a9603cb-3bde-422b-9bff-944306f731b0", port: 19104, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-18-53/4a9603cb-3bde-422b-9bff-944306f731b0.jsonl" },
];

let ok = 0;
for (const s of LIST) {
  const marker = `openboss acp verify ${Date.now()} ${s.id.slice(0, 8)}`;
  process.stdout.write(`[${s.id.slice(0, 8)}] -> :${s.port} `);
  try {
    const adapter = new HttpWorkBuddyAdapter({ baseUrl: `http://127.0.0.1:${s.port}`, authToken: "unused", timeoutMs: 30000 });
    await adapter.promptAsync(s.id, [{ type: "text", text: `这是 OpenBoss ACP 定点验证消息 ${marker}` }]);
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
console.log(`结果: ${ok}/${LIST.length} 成功`);
