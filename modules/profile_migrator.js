const fs = require("fs/promises");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
const legacyProfilePath = path.join(projectRoot, "data", "browser_profile");
const browserProfilesRoot = path.join(projectRoot, "data", "browser_profiles");
const playbackPath = path.join(browserProfilesRoot, "playback");
const workerPath = path.join(browserProfilesRoot, "worker");
const legacyLockPath = path.join(projectRoot, "data", "browser_profile.lock");

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureDir(targetPath) {
  await fs.mkdir(targetPath, { recursive: true });
}

async function countFiles(rootDir) {
  let total = 0;

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
        continue;
      }

      if (entry.isFile() || entry.isSymbolicLink()) {
        total += 1;
      }
    }
  }

  if (await pathExists(rootDir)) {
    await walk(rootDir);
  }

  return total;
}

async function removeLegacyLockIfExists() {
  await fs.rm(legacyLockPath, { force: true }).catch(() => {});
}

async function migrateProfiles() {
  const profilesRootExists = await pathExists(browserProfilesRoot);

  if (profilesRootExists) {
    await removeLegacyLockIfExists();
    return {
      migrated: false,
      playbackPath,
      workerPath,
      filesCopied: 0,
      skipped: true,
      reason: "browser_profiles already exists"
    };
  }

  await ensureDir(browserProfilesRoot);

  let filesCopied = 0;
  if (await pathExists(legacyProfilePath)) {
    await fs.cp(legacyProfilePath, playbackPath, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true
    });
    filesCopied = await countFiles(playbackPath);
  } else {
    await ensureDir(playbackPath);
  }

  await ensureDir(workerPath);
  await removeLegacyLockIfExists();

  return {
    migrated: true,
    playbackPath,
    workerPath,
    filesCopied
  };
}

module.exports = {
  migrateProfiles
};
