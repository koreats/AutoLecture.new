const fs = require("fs/promises");
const path = require("path");
const { resolveDataDir } = require(path.join(__dirname, "profile_manager.js"));

const browserProfilesRoot = resolveDataDir("browser_profiles");

function getLockPath(profileKey) {
  return path.join(browserProfilesRoot, `${profileKey}.lock`);
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

class ProfileLock {
  async acquire(profileKey, timeoutMs = 180000) {
    const startedAt = Date.now();
    const lockPath = getLockPath(profileKey);

    while (Date.now() - startedAt < timeoutMs) {
      try {
        await fs.mkdir(path.dirname(lockPath), { recursive: true });
        const handle = await fs.open(lockPath, "wx");
        await handle.writeFile(`${JSON.stringify({
          pid: process.pid,
          acquired_at: new Date().toISOString(),
          owner: profileKey
        }, null, 2)}\n`, "utf8");
        return handle;
      } catch (error) {
        if (error?.code !== "EEXIST") {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    throw new Error(`Timed out waiting for ${profileKey} profile lock`);
  }

  async release(profileKey, handle) {
    if (!handle) {
      return;
    }

    const lockPath = getLockPath(profileKey);
    await handle.close().catch(() => {});
    await fs.unlink(lockPath).catch(() => {});
  }

  async isLocked(profileKey) {
    return pathExists(getLockPath(profileKey));
  }
}

module.exports = new ProfileLock();
