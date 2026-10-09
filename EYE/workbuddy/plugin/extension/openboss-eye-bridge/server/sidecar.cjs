const { spawn } = require("node:child_process");
const { homedir } = require("node:os");
const { join } = require("node:path");

const RESTART_DELAY_MS = 1000;

function defaultEyeEntry(home) {
  return join(
    home,
    ".workbuddy",
    "plugins",
    "marketplaces",
    "openboss-local",
    "plugins",
    "openboss-EYE",
    "bin",
    "openboss-EYE.js",
  );
}

function startEyeSidecar(options = {}) {
  const home = options.home ?? homedir();
  const entry = options.entry ?? defaultEyeEntry(home);
  const spawnImpl = options.spawn ?? spawn;
  const setTimeoutImpl = options.setTimeout ?? setTimeout;
  const clearTimeoutImpl = options.clearTimeout ?? clearTimeout;
  const restartDelayMs = options.restartDelayMs ?? RESTART_DELAY_MS;
  let child;
  let restartTimer;
  let stopped = false;

  function launch() {
    if (stopped) return;
    const next = spawnImpl(options.execPath ?? process.execPath, [entry, "--mcp"], {
      env: {
        ...process.env,
        ...options.env,
        OPENBOSS_EYE_DIRECTORY: join(home, ".workbuddy"),
      },
      // Keeping stdin open keeps the EYE alive after WorkBuddy's temporary MCP
      // probe exits. If this resident extension dies, the pipe closes and the
      // child performs its normal MCP shutdown without becoming an orphan.
      stdio: ["pipe", "ignore", "ignore"],
    });
    child = next;
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      if (child === next) child = undefined;
      if (!stopped) restartTimer = setTimeoutImpl(launch, restartDelayMs);
    };
    next.once("exit", onExit);
    next.once("error", onExit);
  }

  launch();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (restartTimer !== undefined) {
        clearTimeoutImpl(restartTimer);
        restartTimer = undefined;
      }
      const active = child;
      child = undefined;
      active?.stdin?.end();
    },
  };
}

module.exports = { defaultEyeEntry, startEyeSidecar };
