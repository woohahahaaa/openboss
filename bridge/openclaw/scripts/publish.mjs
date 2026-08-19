import {
  cp,
  mkdtemp,
  rename,
  rm,
  stat,
} from "node:fs/promises";

const sourceDirectory = new URL("../dist/", import.meta.url);
const pluginDirectory = new URL("../plugin/", import.meta.url);
const targetDirectory = new URL("dist", pluginDirectory);

let sourceStats;
try {
  sourceStats = await stat(sourceDirectory);
} catch {
  throw new Error("Cannot publish plugin: compiler output dist/ does not exist.");
}

if (!sourceStats.isDirectory()) {
  throw new Error("Cannot publish plugin: compiler output dist/ is not a directory.");
}

const stagedDirectory = await mkdtemp(new URL(".dist-publish-", pluginDirectory));
await rm(stagedDirectory, { force: true, recursive: true });
await cp(sourceDirectory, stagedDirectory, { recursive: true });

const backupDirectory = await mkdtemp(new URL(".dist-backup-", pluginDirectory));
await rm(backupDirectory, { force: true, recursive: true });

try {
  await rename(targetDirectory, backupDirectory);
  await rename(stagedDirectory, targetDirectory);
  await rm(backupDirectory, { force: true, recursive: true });
} catch (error) {
  await rm(stagedDirectory, { force: true, recursive: true });

  try {
    await rename(backupDirectory, targetDirectory);
  } catch {
    // Preserve the original publication failure if restoring the prior output also fails.
  }

  throw error;
}
