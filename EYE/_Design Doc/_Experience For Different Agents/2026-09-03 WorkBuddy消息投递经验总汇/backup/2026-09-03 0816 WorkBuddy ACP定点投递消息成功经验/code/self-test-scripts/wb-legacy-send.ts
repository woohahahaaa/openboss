import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const SESSIONS = [
  { id: "e85af0e1-b630-4c27-aeee-b9bc671ee32a", port: 56534, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-23-07-50/e85af0e1-b630-4c27-aeee-b9bc671ee32a.jsonl" },
  { id: "f9ea23ae-9686-453b-9e9c-5cd025ec5199", port: 19101, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-46-27/f9ea23ae-9686-453b-9e9c-5cd025ec5199.jsonl" },
  { id: "503993bc-e398-4cc9-9ded-b139f3a83600", port: 19102, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-26-28/503993bc-e398-4cc9-9ded-b139f3a83600.jsonl" },
  { id: "4b3d6129-c85e-4aa6-98e4-224d719f2b96", port: 19103, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-23-53/4b3d6129-c85e-4aa6-98e4-224d719f2b96.jsonl" },
  { id: "4a9603cb-3bde-422b-9bff-944306f731b0", port: 19104, t: "/Users/Agent/.workbuddy/projects/Users-Agent-WorkBuddy-2026-09-02-22-18-53/4a9603cb-3bde-422b-9bff-944306f731b0.jsonl" },
];

const marker = `openboss legacy self-test ${Date.now()}`;
const text = `这是一条 OpenBoss legacy 自测消息 ${marker}`;

async function send(port: number, id: string) {
  const messageID = randomUUID();
  const resp = await fetch(`http://127.0.0.1:${port}/api/v1/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CodeBuddy-Request": "1" },
    body: JSON.stringify({
      id: messageID,
      type: "message",
      source: { platform: "generic", sender: { id: "boss", name: "OpenBoss" }, conversation: { id, type: "direct" } },
      payload: { text },
    }),
  });
  const bodyText = await resp.text();
  return { status: resp.status, body: bodyText.slice(0, 300), messageID };
}

function hasMarker(file: string): boolean {
  try { return readFileSync(file, "utf8").includes(marker); } catch { return false; }
}

for (const s of SESSIONS) {
  process.stdout.write(`[${s.id.slice(0, 8)}] -> 127.0.0.1:${s.port} ...`);
  try {
    const r = await send(s.port, s.id);
    process.stdout.write(` status=${r.status} body=${r.body}\n`);
    const deadline = Date.now() + 60_000;
    let landed = false;
    while (Date.now() < deadline) {
      if (hasMarker(s.t)) { landed = true; break; }
      await new Promise((res) => setTimeout(res, 2000));
    }
    process.stdout.write(`   >> transcript: ${landed ? "收到消息 ✔" : "60s 内未落盘 ✘"}\n`);
  } catch (e) {
    process.stdout.write(` ERROR ${e instanceof Error ? e.message : String(e)}\n`);
  }
}
