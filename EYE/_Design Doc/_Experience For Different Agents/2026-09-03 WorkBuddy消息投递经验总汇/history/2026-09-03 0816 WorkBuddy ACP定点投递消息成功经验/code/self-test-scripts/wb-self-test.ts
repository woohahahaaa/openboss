// OpenBoss WorkBuddy 自测脚本：向最近 N 个活跃 session 注入消息并验证转录落盘。
// 用法: EYE_WB_SELF_TEST_N=<n> bun 脚本
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { HttpWorkBuddyAdapter } from "/Users/Agent/Desktop/vcfiles/wogo/EYE/workbuddy/src/workbuddy.ts";

const PROJECTS = join(homedir(), ".workbuddy", "projects");
const N = Number(process.env.EYE_WB_SELF_TEST_N ?? 5);

interface SessionInfo {
  id: string;
  transcriptPath: string;
  mtimeMs: number;
  cwd?: string;
}

function recentSessions(n: number): SessionInfo[] {
  const out: SessionInfo[] = [];
  for (const project of readdirSync(PROJECTS)) {
    const dir = join(PROJECTS, project);
    let files: string[];
    try { files = readdirSync(dir); } catch { continue; }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const p = join(dir, file);
      const id = file.slice(0, -".jsonl".length);
      const st = statSync(p);
      out.push({ id, transcriptPath: p, mtimeMs: st.mtimeMs });
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, n);
}

function transcriptCwd(session: SessionInfo): string | undefined {
  try {
    const raw = readFileSync(session.transcriptPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        if (typeof rec.cwd === "string" && rec.cwd.length > 0) return rec.cwd;
      } catch { /* skip malformed */ }
    }
  } catch { /* ignore */ }
  return undefined;
}

function activeServePortFor(cwd: string): number | undefined {
  try {
    const ps = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", timeout: 2000 });
    for (const line of ps.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(.*)$/s);
      if (!m || !/\bcodebuddy\b/.test(m[2])) continue;
      const pid = Number.parseInt(m[1], 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      let cwdOut: string;
      try {
        cwdOut = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 1000 });
      } catch { continue; }
      if (!cwdOut.split("\n").some((e) => e === `n${cwd}`)) continue;
      const listen = execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", timeout: 1000 });
      const port = listen.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/)?.[1];
      if (port) return Number.parseInt(port, 10);
    }
  } catch { /* ignore */ }
  return undefined;
}

function transcriptHas(transcriptPath: string, needle: string): boolean {
  try {
    return readFileSync(transcriptPath, "utf8").includes(needle);
  } catch { return false; }
}

async function waitFor(transcriptPath: string, needle: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (transcriptHas(transcriptPath, needle)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function main(): Promise<void> {
  const sessions = recentSessions(N);
  console.log(`最近 ${sessions.length} 个 session:`);
  for (const s of sessions) {
    s.cwd = transcriptCwd(s);
    console.log(`  ${s.id.slice(0, 12)}  mtime=${new Date(s.mtimeMs).toISOString()}  cwd=${s.cwd ?? "?"}`);
  }

  let ok = 0;
  let failed = 0;
  for (const s of sessions) {
    if (s.cwd === undefined) {
      console.log(`\n[SKIP] ${s.id.slice(0, 12)} 无 cwd（transcript 为空）`);
      continue;
    }
    const port = activeServePortFor(s.cwd);
    if (port === undefined) {
      console.log(`\n[SKIP] ${s.id.slice(0, 12)} 该会话当前无活跃 serve 进程（cwd=${s.cwd}）`);
      failed += 1;
      continue;
    }
    const marker = `[openboss self-test ${Date.now()} ${s.id.slice(0, 8)}]`;
    const text = `这是一条 OpenBoss 自测消息 ${marker}`;
    console.log(`\n[TEST] ${s.id.slice(0, 12)} → serve 127.0.0.1:${port} 发送: ${text}`);
    try {
      const adapter = new HttpWorkBuddyAdapter({
        baseUrl: `http://127.0.0.1:${port}`,
        authToken: "self-test-unused",
        timeoutMs: 30_000,
      });
      const accepted = await adapter.promptAsync(s.id, [{ type: "text", text }]);
      console.log(`[SENT] accepted=${accepted}`);
      const landed = await waitFor(s.transcriptPath, marker, 60_000);
      if (landed) {
        console.log(`[OK] transcript 已包含自测消息`);
        ok += 1;
      } else {
        console.log(`[FAIL] 60s 内 transcript 未出现自测消息`);
        failed += 1;
      }
    } catch (err) {
      console.log(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
      failed += 1;
    }
  }

  console.log(`\n结果: ok=${ok} failed=${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});