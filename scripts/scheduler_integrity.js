#!/opt/homebrew/bin/node
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { promisify } = require("util");
const { execFile } = require("child_process");
const { resolveDataFile } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const execFileAsync = promisify(execFile);

const projectRoot = path.resolve(__dirname, "..");
const snapshotPath = resolveDataFile("reports/scheduler_integrity_snapshot.json");
const auditPath = resolveDataFile("reports/scheduler_integrity_audit.json");
const homeDir = process.env.HOME || os.homedir();

const includeRoots = [
  "config",
  "docs",
  "modules",
  "scripts",
  "tests",
  "skills"
].map((segment) => path.join(projectRoot, segment));

const includeFiles = [
  path.join(projectRoot, "AGENTS.md"),
  path.join(projectRoot, "skill.md"),
  path.join(projectRoot, "package.json"),
  path.join(projectRoot, "package-lock.json")
];

const externalFiles = [
  path.join(homeDir, "Library", "LaunchAgents", "com.autolecture.scheduler.plist"),
  path.join(homeDir, ".local", "bin", "autolecture-launchd-runner.js"),
  path.join(homeDir, ".local", "bin", "autolecture-launchd-wrapper.sh"),
  path.join(homeDir, ".agents", "skills", "autolecture", "SKILL.md"),
  path.join(homeDir, ".openclaw", "agents", "autolecture", "agent", "agent.md")
];

const includeExtensions = new Set([
  ".js",
  ".json",
  ".md",
  ".sh",
  ".py",
  ".java",
  ".plist",
  ".toml",
  ".yaml",
  ".yml"
]);

const ignoredDirNames = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "data",
  "memory",
  "output"
]);

function parseArgs(argv) {
  const [command = "check", ...rest] = argv;
  const args = { command };
  for (const rawArg of rest) {
    if (!rawArg.startsWith("--")) {
      continue;
    }
    const [key, value = "true"] = rawArg.slice(2).split("=");
    args[key] = value;
  }
  return args;
}

async function ensureDir(filePath) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function listFilesRecursive(rootPath) {
  const entries = await fs.readdir(rootPath, { withFileTypes: true });
  const collected = [];

  for (const entry of entries) {
    const fullPath = path.join(rootPath, entry.name);
    if (entry.isDirectory()) {
      if (ignoredDirNames.has(entry.name)) {
        continue;
      }
      collected.push(...await listFilesRecursive(fullPath));
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (!includeExtensions.has(path.extname(entry.name).toLowerCase())) {
      continue;
    }
    collected.push(fullPath);
  }

  return collected;
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const content = await fs.readFile(filePath);
  hash.update(content);
  return hash.digest("hex");
}

function toProjectRelative(filePath) {
  if (filePath.startsWith(projectRoot + path.sep)) {
    return path.relative(projectRoot, filePath);
  }
  return filePath;
}

async function buildManifest() {
  const files = new Set();

  for (const rootPath of includeRoots) {
    if (await exists(rootPath)) {
      for (const filePath of await listFilesRecursive(rootPath)) {
        files.add(filePath);
      }
    }
  }

  for (const filePath of [...includeFiles, ...externalFiles]) {
    if (await exists(filePath)) {
      files.add(filePath);
    }
  }

  const manifestEntries = [];
  for (const filePath of [...files].sort()) {
    const stats = await fs.stat(filePath);
    manifestEntries.push({
      path: toProjectRelative(filePath),
      absolute_path: filePath,
      size: stats.size,
      mtime: stats.mtime.toISOString(),
      sha256: await sha256File(filePath)
    });
  }

  return manifestEntries;
}

async function readJsonIfExists(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

async function runCommand(command, args) {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: projectRoot,
      maxBuffer: 1024 * 1024 * 4
    });
    return stdout;
  } catch (error) {
    return error.stdout || error.stderr || error.message;
  }
}

async function getLaunchdSummary() {
  const raw = await runCommand("launchctl", ["print", `gui/${process.getuid()}/com.autolecture.scheduler`]);
  const lines = String(raw || "").split("\n");
  const extract = (pattern) => {
    const line = lines.find((entry) => pattern.test(entry));
    return line ? line.trim() : null;
  };

  return {
    raw_excerpt: lines.slice(0, 80),
    state: extract(/^\s*state = /),
    program: extract(/^\s*program = /),
    stdout_path: extract(/^\s*stdout path = /),
    stderr_path: extract(/^\s*stderr path = /),
    runs: extract(/^\s*runs = /),
    last_exit_code: extract(/^\s*last exit code = /)
  };
}

async function getSchedulerResultSummary() {
  const state = await readJsonIfExists(resolveDataFile("state.json"), {});
  const latestReport = await readJsonIfExists(resolveDataFile("reports/latest_weekly_report.json"), {});
  const preflight = await readJsonIfExists(path.join(homeDir, ".autolecture", "reports", "latest_preflight_report.json"), {});

  return {
    state: {
      status: state?.status || null,
      current_stage: state?.current_stage || null,
      current_week: state?.current_week || null,
      last_error: state?.last_error || null,
      updated_at: state?.updated_at || null
    },
    latest_report: {
      status: latestReport?.status || null,
      reportDate: latestReport?.reportDate || null,
      fatal_stage: latestReport?.fatal_stage || null,
      fatal_error: latestReport?.fatal_error || null,
      week_detection_source: latestReport?.week_detection_source || null,
      week_detection_warning: latestReport?.week_detection_warning || null
    },
    preflight: {
      status: preflight?.status || null,
      checked_at: preflight?.checked_at || null,
      fatal_error: preflight?.fatal_error || null
    },
    launchd: await getLaunchdSummary()
  };
}

async function writeJson(filePath, value) {
  await ensureDir(filePath);
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function createSnapshot(args = {}) {
  const manifest = await buildManifest();
  const snapshot = {
    created_at: new Date().toISOString(),
    label: args.label || null,
    file_count: manifest.length,
    files: manifest
  };
  await writeJson(snapshotPath, snapshot);
  return snapshot;
}

function compareManifest(snapshotFiles, currentFiles) {
  const previousMap = new Map(snapshotFiles.map((entry) => [entry.path, entry]));
  const currentMap = new Map(currentFiles.map((entry) => [entry.path, entry]));

  const changed = [];
  const added = [];
  const removed = [];

  for (const [filePath, currentEntry] of currentMap.entries()) {
    const previousEntry = previousMap.get(filePath);
    if (!previousEntry) {
      added.push(currentEntry);
      continue;
    }
    if (previousEntry.sha256 !== currentEntry.sha256) {
      changed.push({
        path: filePath,
        before_sha256: previousEntry.sha256,
        after_sha256: currentEntry.sha256,
        before_mtime: previousEntry.mtime,
        after_mtime: currentEntry.mtime
      });
    }
  }

  for (const [filePath, previousEntry] of previousMap.entries()) {
    if (!currentMap.has(filePath)) {
      removed.push(previousEntry);
    }
  }

  return {
    status: changed.length || added.length || removed.length ? "drift_detected" : "clean",
    changed,
    added: added.map((entry) => ({ path: entry.path, sha256: entry.sha256, mtime: entry.mtime })),
    removed: removed.map((entry) => ({ path: entry.path, sha256: entry.sha256, mtime: entry.mtime }))
  };
}

async function checkSnapshot() {
  const snapshot = await readJsonIfExists(snapshotPath, null);
  if (!snapshot?.files) {
    throw new Error(`Snapshot not found: ${snapshotPath}`);
  }

  const currentManifest = await buildManifest();
  const diff = compareManifest(snapshot.files, currentManifest);
  const audit = {
    checked_at: new Date().toISOString(),
    snapshot_path: snapshotPath,
    snapshot_created_at: snapshot.created_at,
    integrity: diff,
    scheduler_result: await getSchedulerResultSummary()
  };
  await writeJson(auditPath, audit);
  return audit;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "snapshot") {
    const snapshot = await createSnapshot(args);
    console.log(JSON.stringify({
      ok: true,
      mode: "snapshot",
      snapshot_path: snapshotPath,
      created_at: snapshot.created_at,
      file_count: snapshot.file_count
    }, null, 2));
    return;
  }

  if (args.command === "check") {
    const audit = await checkSnapshot();
    console.log(JSON.stringify({
      ok: true,
      mode: "check",
      audit_path: auditPath,
      checked_at: audit.checked_at,
      integrity_status: audit.integrity.status,
      changed_count: audit.integrity.changed.length,
      added_count: audit.integrity.added.length,
      removed_count: audit.integrity.removed.length,
      scheduler_result: audit.scheduler_result
    }, null, 2));
    return;
  }

  throw new Error(`Unsupported command: ${args.command}`);
}

main().catch((error) => {
  console.error(JSON.stringify({
    ok: false,
    error: error.message
  }, null, 2));
  process.exitCode = 1;
});
