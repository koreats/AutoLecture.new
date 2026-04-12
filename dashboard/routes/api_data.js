const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

const profileManager = require(path.join(__dirname, "..", "..", "modules", "profile_manager.js"));
const stateManager = require(path.join(__dirname, "..", "..", "modules", "state_manager.js"));
const configLoader = require(path.join(__dirname, "..", "..", "modules", "config_loader.js"));
const { sendJSON, sendError } = require(path.join(__dirname, "helpers.js"));

const projectRoot = path.resolve(__dirname, "..", "..");
const legacyDataRoot = path.join(projectRoot, "data");
const legacyAudioPath = path.join(legacyDataRoot, "audio");
const activeProfilePath = path.join(projectRoot, "config", "active_profile.json");

const FILE_NAMES = [
  "state.json",
  "cookies.json",
  "notices_history.json",
  "materials_history.json",
  "google_token.json",
  "calendar_deadline_reminder_state.json"
];

const DIRECTORY_NAMES = [
  "notes",
  "reports",
  "transcripts",
  "notice_attachments",
  "materials",
  "browser_profiles",
  "exam_sessions",
  "report_drafts",
  "report_research",
  "report_topics",
  "assignment_sessions",
  "question_drafts",
  "schedule"
];

const EXCLUDED_DIRECTORIES = new Set(["investigation", "logs", "backups", "temp", "audio"]);

function pathExists(targetPath) {
  try {
    fs.accessSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function toNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

async function getFileSize(targetPath) {
  const stats = await fsp.stat(targetPath);
  return stats.size;
}

async function getDirectoryStats(targetPath) {
  let totalSize = 0;
  let itemCount = 0;

  async function walk(currentPath) {
    const entries = await fsp.readdir(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const nextPath = path.join(currentPath, entry.name);
      if (entry.isSymbolicLink()) {
        itemCount += 1;
        try {
          totalSize += (await fsp.stat(nextPath)).size;
        } catch {}
        continue;
      }
      if (entry.isDirectory()) {
        itemCount += 1;
        await walk(nextPath);
        continue;
      }
      itemCount += 1;
      totalSize += (await fsp.stat(nextPath)).size;
    }
  }

  await walk(targetPath);
  return { size: totalSize, items: itemCount };
}

async function readJsonIfExists(targetPath) {
  try {
    return JSON.parse(await fsp.readFile(targetPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function ensureIdleState() {
  const state = await stateManager.load();
  const activeLanes = Object.values(state.lanes || {}).filter((lane) => String(lane?.status || "").toLowerCase() === "running");
  if (state.status !== "idle" || activeLanes.length > 0) {
    const error = new Error(`migration is only allowed while idle (current status: ${state.status})`);
    error.statusCode = 409;
    throw error;
  }
  return state;
}

function resolveCurrentTerm(activeProfileId) {
  const discovered = profileManager.loadDiscovered(activeProfileId);
  return discovered?.term?.termKey || "current";
}

function getProfileDataRoot(profileId) {
  return path.join(projectRoot, "profiles", profileId, "data");
}

function getTermRoot(profileId, termKey) {
  return path.join(getProfileDataRoot(profileId), termKey);
}

async function listMigrationSources() {
  const filesToMove = [];
  const dirsToMove = [];

  for (const fileName of FILE_NAMES) {
    const absolute = path.join(legacyDataRoot, fileName);
    if (!pathExists(absolute)) {
      continue;
    }
    filesToMove.push({
      kind: "file",
      name: fileName,
      source: absolute,
      size: await getFileSize(absolute)
    });
  }

  for (const dirName of DIRECTORY_NAMES) {
    if (EXCLUDED_DIRECTORIES.has(dirName)) {
      continue;
    }
    const absolute = path.join(legacyDataRoot, dirName);
    if (!pathExists(absolute)) {
      continue;
    }
    const stats = await getDirectoryStats(absolute);
    dirsToMove.push({
      kind: "dir",
      name: dirName,
      source: absolute,
      size: stats.size,
      items: stats.items
    });
  }

  return { filesToMove, dirsToMove };
}

async function buildDryRunPlan(profileId, termKey, backupEnabled) {
  const { filesToMove, dirsToMove } = await listMigrationSources();
  const termRoot = getTermRoot(profileId, termKey);
  const backupPath = path.join(legacyDataRoot, "backups", `pre_nested_migration_${new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}`);

  return {
    source: "data/",
    target: path.relative(projectRoot, termRoot),
    files_to_move: filesToMove.map((entry) => ({
      from: path.relative(projectRoot, entry.source),
      to: path.relative(projectRoot, path.join(termRoot, entry.name)),
      size: entry.size
    })),
    dirs_to_move: dirsToMove.map((entry) => ({
      from: path.relative(projectRoot, entry.source) + "/",
      to: path.relative(projectRoot, path.join(termRoot, entry.name)) + "/",
      items: entry.items,
      size: entry.size
    })),
    symlinks_to_create: [
      ...filesToMove.map((entry) => ({
        from: path.relative(projectRoot, entry.source),
        to: path.relative(projectRoot, path.join(termRoot, entry.name))
      })),
      ...dirsToMove.map((entry) => ({
        from: path.relative(projectRoot, entry.source),
        to: path.relative(projectRoot, path.join(termRoot, entry.name))
      }))
    ],
    backup_path: backupEnabled ? path.relative(projectRoot, backupPath) : null,
    estimated_time_seconds: Math.max(1, Math.ceil((filesToMove.length + dirsToMove.length) / 3))
  };
}

async function movePath(sourcePath, targetPath) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  try {
    await fsp.rename(sourcePath, targetPath);
  } catch (error) {
    if (error.code !== "EXDEV") {
      throw error;
    }
    await fsp.cp(sourcePath, targetPath, { recursive: true });
    await fsp.rm(sourcePath, { recursive: true, force: true });
  }
}

async function recreateSymlink(linkPath, targetPath, type = "file") {
  await fsp.rm(linkPath, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(path.dirname(linkPath), { recursive: true });
  const relativeTarget = path.relative(path.dirname(linkPath), targetPath);
  await fsp.symlink(relativeTarget, linkPath, type);
}

async function backupLegacyData(backupPath) {
  await fsp.mkdir(backupPath, { recursive: true });
  for (const name of [...FILE_NAMES, ...DIRECTORY_NAMES]) {
    const source = path.join(legacyDataRoot, name);
    if (!pathExists(source) || EXCLUDED_DIRECTORIES.has(name)) {
      continue;
    }
    await fsp.cp(source, path.join(backupPath, name), { recursive: true });
  }
}

async function setDataLayout(profileId, dataLayout) {
  const current = await readJsonIfExists(activeProfilePath) || { active_profile_id: profileId, data_layout: "flat" };
  current.active_profile_id = profileId;
  current.data_layout = dataLayout;
  await fsp.writeFile(activeProfilePath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
}

async function executeMigration(profileId, termKey, options = {}) {
  const { dryRun = false, backup = true } = options;
  const plan = await buildDryRunPlan(profileId, termKey, backup);
  if (dryRun) {
    return { dry_run: true, plan };
  }

  const backupPath = plan.backup_path ? path.join(projectRoot, plan.backup_path) : null;
  const termRoot = getTermRoot(profileId, termKey);
  const profileRoot = getProfileDataRoot(profileId);
  const startedAt = Date.now();
  const { filesToMove, dirsToMove } = await listMigrationSources();

  if (backup && backupPath) {
    await backupLegacyData(backupPath);
  }

  await fsp.mkdir(termRoot, { recursive: true });

  for (const entry of filesToMove) {
    const targetPath = path.join(termRoot, entry.name);
    await movePath(entry.source, targetPath);
    await recreateSymlink(entry.source, targetPath, "file");
    await recreateSymlink(path.join(profileRoot, entry.name), targetPath, "file");
  }

  for (const entry of dirsToMove) {
    const targetPath = path.join(termRoot, entry.name);
    await movePath(entry.source, targetPath);
    await recreateSymlink(entry.source, targetPath, "dir");
    await recreateSymlink(path.join(profileRoot, entry.name), targetPath, "dir");
  }

  if (pathExists(legacyAudioPath)) {
    await recreateSymlink(path.join(profileRoot, "audio"), legacyAudioPath, "dir");
  }

  await setDataLayout(profileId, "nested");
  configLoader.reload();

  return {
    success: true,
    migrated_files: filesToMove.length,
    migrated_dirs: dirsToMove.length,
    symlinks_created: filesToMove.length * 2 + dirsToMove.length * 2 + (pathExists(legacyAudioPath) ? 1 : 0),
    backup_path: plan.backup_path,
    new_data_layout: "nested",
    elapsed_ms: Date.now() - startedAt,
    restart_required: true
  };
}

async function executeRollback(profileId, options = {}) {
  const { dryRun = false } = options;
  const termKey = resolveCurrentTerm(profileId);
  const termRoot = getTermRoot(profileId, termKey);
  const profileRoot = getProfileDataRoot(profileId);
  const startedAt = Date.now();
  const { filesToMove, dirsToMove } = await listMigrationSources();

  if (dryRun) {
    return {
      dry_run: true,
      term_key: termKey,
      paths_to_restore: [
        ...filesToMove.map((entry) => entry.name),
        ...dirsToMove.map((entry) => entry.name)
      ]
    };
  }

  for (const entry of filesToMove) {
    const legacyPath = path.join(legacyDataRoot, entry.name);
    const targetPath = path.join(termRoot, entry.name);
    await fsp.rm(legacyPath, { force: true, recursive: true }).catch(() => {});
    if (pathExists(targetPath)) {
      await movePath(targetPath, legacyPath);
    }
    await fsp.rm(path.join(profileRoot, entry.name), { force: true, recursive: true }).catch(() => {});
  }

  for (const entry of dirsToMove) {
    const legacyPath = path.join(legacyDataRoot, entry.name);
    const targetPath = path.join(termRoot, entry.name);
    await fsp.rm(legacyPath, { force: true, recursive: true }).catch(() => {});
    if (pathExists(targetPath)) {
      await movePath(targetPath, legacyPath);
    }
    await fsp.rm(path.join(profileRoot, entry.name), { force: true, recursive: true }).catch(() => {});
  }

  await fsp.rm(path.join(profileRoot, "audio"), { force: true, recursive: true }).catch(() => {});
  await setDataLayout(profileId, "flat");
  configLoader.reload();

  return {
    success: true,
    restored_term: termKey,
    elapsed_ms: Date.now() - startedAt,
    new_data_layout: "flat",
    restart_required: true
  };
}

async function collectDataStats(activeProfileId) {
  const state = await stateManager.load();
  const notices = await readJsonIfExists(path.join(legacyDataRoot, "notices_history.json"));
  const materials = await readJsonIfExists(path.join(legacyDataRoot, "materials_history.json"));
  const notesPath = path.join(legacyDataRoot, "notes");
  const reportsPath = path.join(legacyDataRoot, "reports");

  const notesStats = pathExists(notesPath) ? await getDirectoryStats(notesPath) : { items: 0, size: 0 };
  const reportsStats = pathExists(reportsPath) ? await getDirectoryStats(reportsPath) : { items: 0, size: 0 };

  const sourcePlan = await buildDryRunPlan(activeProfileId, resolveCurrentTerm(activeProfileId), false);
  const totalBytes = [
    ...(sourcePlan.files_to_move || []).map((entry) => entry.size || 0),
    ...(sourcePlan.dirs_to_move || []).map((entry) => entry.size || 0)
  ].reduce((sum, value) => sum + value, 0);

  return {
    state_json_size: pathExists(path.join(legacyDataRoot, "state.json")) ? await getFileSize(path.join(legacyDataRoot, "state.json")) : 0,
    total_completed: Array.isArray(state.completed) ? state.completed.length : 0,
    notices_count: Array.isArray(notices?.processed_notices) ? notices.processed_notices.length : 0,
    materials_count: Array.isArray(materials?.processed_materials) ? materials.processed_materials.length : 0,
    notes_count: notesStats.items,
    reports_count: reportsStats.items,
    total_data_size_mb: Math.round((totalBytes / (1024 * 1024)) * 10) / 10
  };
}

async function listTerms(activeProfileId) {
  const activeProfile = profileManager.getActiveProfile();
  const currentTerm = resolveCurrentTerm(activeProfileId);

  if (activeProfile.data_layout !== "nested") {
    const stats = await collectDataStats(activeProfileId);
    return {
      data_layout: activeProfile.data_layout,
      terms: [{
        term_key: currentTerm,
        label: `${currentTerm.replace("-", "학년도 ")}학기`,
        is_current: true,
        data_size_mb: stats.total_data_size_mb,
        completed_count: stats.total_completed,
        path: "data/"
      }]
    };
  }

  const profileRoot = getProfileDataRoot(activeProfileId);
  if (!pathExists(profileRoot)) {
    return { data_layout: activeProfile.data_layout, terms: [] };
  }

  const entries = await fsp.readdir(profileRoot, { withFileTypes: true });
  const terms = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const termPath = path.join(profileRoot, entry.name);
    const state = await readJsonIfExists(path.join(termPath, "state.json"));
    const dirStats = await getDirectoryStats(termPath);
    terms.push({
      term_key: entry.name,
      label: `${entry.name.replace("-", "학년도 ")}학기`,
      is_current: entry.name === currentTerm,
      data_size_mb: Math.round((dirStats.size / (1024 * 1024)) * 10) / 10,
      completed_count: Array.isArray(state?.completed) ? state.completed.length : 0,
      path: path.relative(projectRoot, termPath)
    });
  }

  return { data_layout: activeProfile.data_layout, terms };
}

module.exports = function registerDataRoutes(router) {
  router.get("/api/data/layout", async (_req, res) => {
    const activeProfile = profileManager.getActiveProfile();
    const currentTerm = resolveCurrentTerm(activeProfile.active_profile_id);
    const termRoot = getTermRoot(activeProfile.active_profile_id, currentTerm);
    const termsInfo = await listTerms(activeProfile.active_profile_id);
    const dataStats = await collectDataStats(activeProfile.active_profile_id);
    const profileRoot = getProfileDataRoot(activeProfile.active_profile_id);

    sendJSON(res, {
      active_profile_id: activeProfile.active_profile_id,
      data_layout: activeProfile.data_layout,
      data_root: activeProfile.data_layout === "flat" ? legacyDataRoot : termRoot,
      can_migrate_to_nested: activeProfile.data_layout === "flat" && !pathExists(termRoot),
      can_rollback_to_flat: activeProfile.data_layout === "nested" && termsInfo.terms.length > 0,
      current_term: currentTerm,
      profile_data_root: profileRoot,
      data_stats: dataStats
    });
  });

  router.get("/api/data/terms", async (_req, res) => {
    sendJSON(res, await listTerms(profileManager.getActiveProfileId()));
  });

  router.post("/api/data/migrate", async (req, res) => {
    await ensureIdleState();
    const activeProfileId = profileManager.getActiveProfileId();
    const targetLayout = req.body?.target_layout;
    const termKey = String(req.body?.term_key || resolveCurrentTerm(activeProfileId)).trim();
    const backup = req.body?.backup !== false;
    const dryRun = req.body?.dry_run !== false ? true : false;

    if (targetLayout !== "nested") {
      sendError(res, "target_layout must be nested", 400, undefined, "TARGET_LAYOUT_INVALID");
      return;
    }
    if (!termKey) {
      sendError(res, "term_key is required", 400, undefined, "TERM_KEY_REQUIRED");
      return;
    }

    sendJSON(res, await executeMigration(activeProfileId, termKey, { backup, dryRun }));
  });

  router.post("/api/data/rollback", async (req, res) => {
    await ensureIdleState();
    const activeProfileId = profileManager.getActiveProfileId();
    const dryRun = Boolean(req.body?.dry_run);
    sendJSON(res, await executeRollback(activeProfileId, { dryRun }));
  });

  router.put("/api/data/term-key", async (req, res) => {
    const activeProfileId = profileManager.getActiveProfileId();
    const termKey = String(req.body?.term_key || "").trim();
    const label = String(req.body?.label || "").trim();

    if (!termKey) {
      sendError(res, "term_key is required", 400, undefined, "TERM_KEY_REQUIRED");
      return;
    }

    const discovered = profileManager.loadDiscovered(activeProfileId) || {};
    const updated = {
      ...discovered,
      term: {
        ...(discovered.term || {}),
        termKey,
        label: label || discovered.term?.label || null
      },
      detected_at: discovered.detected_at || new Date().toISOString()
    };

    await profileManager.saveDiscovered(activeProfileId, updated);
    sendJSON(res, {
      active_profile_id: activeProfileId,
      term_key: termKey,
      label: updated.term.label
    });
  });

  router.delete("/api/data/terms/:termKey", async (req, res) => {
    await ensureIdleState();
    const activeProfile = profileManager.getActiveProfile();
    if (activeProfile.data_layout !== "nested") {
      sendError(res, "term deletion is only available in nested layout", 400, undefined, "TERM_DELETE_LAYOUT_INVALID");
      return;
    }

    const currentTerm = resolveCurrentTerm(activeProfile.active_profile_id);
    if (req.params.termKey === currentTerm) {
      sendError(res, "current term cannot be deleted", 400, undefined, "CURRENT_TERM_DELETE_FORBIDDEN");
      return;
    }

    const termPath = getTermRoot(activeProfile.active_profile_id, req.params.termKey);
    if (!pathExists(termPath)) {
      sendError(res, `term not found: ${req.params.termKey}`, 404, undefined, "TERM_NOT_FOUND");
      return;
    }

    await fsp.rm(termPath, { recursive: true, force: true });
    sendJSON(res, { deleted: true, term_key: req.params.termKey });
  });
};
