import { HttpWorkBuddyAdapter } from "/Users/Agent/Desktop/vcfiles/wogo/EYE/workbuddy/src/workbuddy.ts";
import { readFileSync } from "node:fs";

const TOKEN = "gHa4Z3F-Is7Jby8VsMzbbdJ0AfeQ-m0GR-l_EV6_EgU";
const TEXT = "openboss wooh";
const LIST = [
  { label: "aa875a15", port: 57427, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-03-08-14-09/aa875a15-93e3-4024-a3f4-80e28bf76837.jsonl" },
  { label: "e85af0e1", port: 19201, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-23-07-50/e85af0e1-b630-4c27-aeee-b9bc671ee32a.jsonl" },
  { label: "f9ea23ae", port: 19202, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-46-27/f9ea23ae-9686-453b-9e9c-5cd025ec5199.jsonl" },
];

let ok = 0;
for (const s of LIST) {
  process.stdout.write(`[${s.label}] -> :${s.port} `);
  try {
    const adapter = new HttpWorkBuddyAdapter({ baseUrl: `http://127.0.0.1:${s.port}`, authToken: TOKEN, timeoutMs: 30000 });
    const accepted = await adapter.promptAsync(s.t.split("/").pop()!.slice(0, -6), [{ type: "text", text: TEXT }]);
    if (!accepted) { console.log("✘ 未接受"); continue; }
    const deadline = Date.now() + 90000;
    let landed = false;
    while (Date.now() < deadline) {
      try { if (readFileSync(s.t, "utf8").includes(TEXT)) { landed = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log(landed ? "✔ 落盘 openboss wooh" : "✘ 90s 未落盘");
    if (landed) ok++;
  } catch (e) {
    console.log(`ERR ${e instanceof Error ? e.message : String(e)}`);
  }
}
console.log(`\n结果: ${ok}/${LIST.length} 成功`);
