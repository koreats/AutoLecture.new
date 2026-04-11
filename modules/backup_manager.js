const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const projectRoot = path.resolve(__dirname, "..");

const INTERNAL_TARGETS = [
  { type: "file", source: path.join(projectRoot, "config", "settings.json"), backup: "config/settings.json", required: true },
  { type: "file", source: path.join(projectRoot, "config", "selectors.json"), backup: "config/selectors.json", required: true },
  { type: "file", source: path.join(projectRoot, "data", "cookies.json"), backup: "data/cookies.json", required: true },
  { type: "file", source: path.join(projectRoot, "data", "state.json"), backup: "data/state.json", required: true },
  { type: "directory", source: path.join(projectRoot, "data", "browser_profile"), backup: "data/browser_profile", required: true },
  { type: "file", source: path.join(projectRoot, "modules", "orchestrator.js"), backup: "modules/orchestrator.js", required: true },
  { type: "file", source: path.join(projectRoot, "scripts", "play_lectures.js"), backup: "scripts/play_lectures.js", required: true },
  { type: "file", source: path.join(projectRoot, "scripts", "login.js"), backup: "scripts/login.js", required: true },
  { type: "file", source: path.join(projectRoot, "scripts", "download_audio.js"), backup: "scripts/download_audio.js", required: true },
  { type: "file", source: path.join(projectRoot, "scripts", "collect_notices.js"), backup: "scripts/collect_notices.js", required: true },
  { type: "file", source: path.join(projectRoot, "scripts", "collect_materials.js"), backup: "scripts/collect_materials.js", required: true }
];

const OPTIONAL_EXTERNAL_SOURCES = [
  "/Users/aimac/.openclaw/agents/autolecture/agent/agent.md",
  "/Users/aimac/.openclaw/agents/autolecture/agent/auth-profiles.json",
  "/Users/aimac/.openclaw/agents/autolecture/agent/models.json",
  "/Users/aimac/.agents/skills/autolecture/SKILL.md",
  "/Users/aimac/Library/LaunchAgents/com.autolecture.scheduler.plist",
  "/Users/aimac/.local/bin/autolecture-launchd-runner.js",
  "/Users/aimac/.local/bin/autolecture-launchd-wrapper.sh"
];

const OPTIONAL_EXTERNAL_TARGETS = OPTIONAL_EXTERNAL_SOURCES.map((source) => ({
  type: "file",
  source,
  backup: buildExternalBackupPath(source),
  required: false
}));

const ALL_TARGETS = [...INTERNAL_TARGETS, ...OPTIONAL_EXTERNAL_TARGETS];

function buildExternalBackupPath(absolutePath) {
  return path.join("external", ...String(absolutePath).split(path.sep).filter(Boolean));
}

function normalizeRelativePath(targetPath) {
  return String(targetPath || "").replace(/\\/g, "/");
}

function normalizeLabel(label) {
  const normalized = String(label || "snapshot")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
  return normalized || "snapshot";
}

function buildTimestampSegment(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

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

async function ensureParentDir(filePath) {
  await ensureDir(path.dirname(filePath));
}

async function writeJson(filePath, payload) {
  await ensureParentDir(filePath);
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const content = await fs.readFile(filePath);
  hash.update(content);
  return hash.digest("hex");
}

async function copyDirectoryRecursive(sourceDir, destinationDir) {
  await ensureDir(destinationDir);
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });

  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const destinationPath = path.join(destinationDir, entry.name);

    if (entry.isDirectory()) {
      await copyDirectoryRecursive(sourcePath, destinationPath);
      continue;
    }

    if (entry.isFile()) {
      await ensureParentDir(destinationPath);
      await fs.copyFile(sourcePath, destinationPath);
      continue;
    }

    if (entry.isSymbolicLink()) {
      const linkTarget = await fs.readlink(sourcePath);
      await ensureParentDir(destinationPath);
      await fs.symlink(linkTarget, destinationPath);
    }
  }
}

async function getDirectorySnapshotStats(rootDir) {
  let fileCount = 0;
  let totalBytes = 0;

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
        continue;
      }

      if (entry.isFile()) {
        const stats = await fs.stat(entryPath);
        fileCount += 1;
        totalBytes += stats.size;
        continue;
      }

      if (entry.isSymbolicLink()) {
        const stats = await fs.lstat(entryPath);
        fileCount += 1;
        totalBytes += stats.size;
      }
    }
  }

  await walk(rootDir);
  return { fileCount, totalBytes };
}

function resolveSnapshotRoot(snapshotPath) {
  if (!snapshotPath) {
    throw new Error("snapshotPath is required");
  }

  if (path.basename(snapshotPath) === "manifest.json") {
    return path.dirname(path.resolve(snapshotPath));
  }

  return path.resolve(snapshotPath);
}

async function buildFileManifestEntry(target, snapshotRoot) {
  const backupAbsolutePath = path.join(snapshotRoot, target.backup);
  await ensureParentDir(backupAbsolutePath);
  await fs.copyFile(target.source, backupAbsolutePath);
  const stats = await fs.stat(backupAbsolutePath);

  return {
    type: "file",
    source: target.source,
    backup: normalizeRelativePath(target.backup),
    sha256: await sha256File(backupAbsolutePath),
    size_bytes: stats.size
  };
}

async function buildDirectoryManifestEntry(target, snapshotRoot) {
  const backupAbsolutePath = path.join(snapshotRoot, target.backup);
  await copyDirectoryRecursive(target.source, backupAbsolutePath);
  const stats = await getDirectorySnapshotStats(backupAbsolutePath);

  return {
    type: "directory",
    source: target.source,
    backup: normalizeRelativePath(target.backup),
    sha256: null,
    size_bytes: stats.totalBytes,
    file_count: stats.fileCount
  };
}

async function createBackupSnapshot(label) {
  const normalizedLabel = normalizeLabel(label);
  const createdAt = new Date();
  const snapshotRoot = path.join(projectRoot, "data", "backups", normalizedLabel, buildTimestampSegment(createdAt));
  const skipped = [];
  const files = [];

  await ensureDir(snapshotRoot);

  for (const target of ALL_TARGETS) {
    const exists = await pathExists(target.source);
    if (!exists) {
      if (target.required) {
        throw new Error(`Required backup target not found: ${target.source}`);
      }
      skipped.push({ source: target.source, reason: "missing_optional_target" });
      continue;
    }

    if (target.type === "directory") {
      files.push(await buildDirectoryManifestEntry(target, snapshotRoot));
      continue;
    }

    files.push(await buildFileManifestEntry(target, snapshotRoot));
  }

  const manifest = {
    label: normalizedLabel,
    created_at: createdAt.toISOString(),
    files
  };
  const manifestPath = path.join(snapshotRoot, "manifest.json");
  await writeJson(manifestPath, manifest);

  return {
    ok: true,
    label: normalizedLabel,
    created_at: manifest.created_at,
    snapshotPath: snapshotRoot,
    manifestPath,
    file_count: files.length,
    skipped
  };
}

async function verifyFileEntry(snapshotRoot, entry) {
  const backupAbsolutePath = path.join(snapshotRoot, entry.backup);
  if (!(await pathExists(backupAbsolutePath))) {
    return {
      type: entry.type || "file",
      source: entry.source,
      backup: entry.backup,
      pass: false,
      reason: "missing_backup_file"
    };
  }

  const stats = await fs.stat(backupAbsolutePath);
  const actualSha = await sha256File(backupAbsolutePath);
  const pass = actualSha === entry.sha256 && stats.size === Number(entry.size_bytes || 0);

  return {
    type: entry.type || "file",
    source: entry.source,
    backup: entry.backup,
    pass,
    expected_sha256: entry.sha256,
    actual_sha256: actualSha,
    expected_size_bytes: Number(entry.size_bytes || 0),
    actual_size_bytes: stats.size,
    reason: pass ? "ok" : "hash_or_size_mismatch"
  };
}

async function verifyDirectoryEntry(snapshotRoot, entry) {
  const backupAbsolutePath = path.join(snapshotRoot, entry.backup);
  if (!(await pathExists(backupAbsolutePath))) {
    return {
      type: entry.type || "directory",
      source: entry.source,
      backup: entry.backup,
      pass: false,
      reason: "missing_backup_directory"
    };
  }

  const stats = await fs.stat(backupAbsolutePath);
  if (!stats.isDirectory()) {
    return {
      type: entry.type || "directory",
      source: entry.source,
      backup: entry.backup,
      pass: false,
      reason: "backup_path_is_not_directory"
    };
  }

  const actualStats = await getDirectorySnapshotStats(backupAbsolutePath);
  const expectedFileCount = Number(entry.file_count || 0);
  const expectedSizeBytes = Number(entry.size_bytes || 0);
  const pass = actualStats.fileCount === expectedFileCount && actualStats.totalBytes === expectedSizeBytes;

  return {
    type: entry.type || "directory",
    source: entry.source,
    backup: entry.backup,
    pass,
    expected_file_count: expectedFileCount,
    actual_file_count: actualStats.fileCount,
    expected_size_bytes: expectedSizeBytes,
    actual_size_bytes: actualStats.totalBytes,
    reason: pass ? "ok" : "directory_stats_mismatch"
  };
}

async function verifyBackup(snapshotPath) {
  const snapshotRoot = resolveSnapshotRoot(snapshotPath);
  const manifestPath = path.join(snapshotRoot, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const results = [];

  for (const entry of manifest.files || []) {
    if (entry.type === "directory") {
      results.push(await verifyDirectoryEntry(snapshotRoot, entry));
      continue;
    }

    results.push(await verifyFileEntry(snapshotRoot, entry));
  }

  const allPassed = results.every((entry) => entry.pass === true);
  return {
    ok: allPassed,
    label: manifest.label || null,
    checked_at: new Date().toISOString(),
    snapshotPath: snapshotRoot,
    manifestPath,
    all_passed: allPassed,
    results
  };
}

module.exports = {
  createBackupSnapshot,
  verifyBackup
};
