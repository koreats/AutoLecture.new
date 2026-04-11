const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
const configDir = path.join(projectRoot, "config");
const profilesRoot = path.join(projectRoot, "profiles");
const settingsPath = path.join(configDir, "settings.json");
const activeProfilePath = path.join(configDir, "active_profile.json");
const configIdentityPath = path.join(configDir, "identity.json");
const configIntegrationsPath = path.join(configDir, "integrations.json");
const configIntegrationsLocalPath = path.join(configDir, "integrations.local.json");
const defaultActiveProfile = Object.freeze({
  active_profile_id: "default",
  data_layout: "flat"
});

const identitySections = ["auth", "subjects", "course", "report"];
const integrationSections = ["telegram", "notion", "google_calendar", "google_drive", "llm", "whisper"];

function pathExists(targetPath) {
  try {
    fs.accessSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneValue(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneValue(entry));
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneValue(entry)]));
  }
  return value;
}

function mergeValues(baseValue, overrideValue) {
  if (overrideValue === undefined) {
    return cloneValue(baseValue);
  }
  if (Array.isArray(overrideValue)) {
    return cloneValue(overrideValue);
  }
  if (isPlainObject(baseValue) && isPlainObject(overrideValue)) {
    const merged = cloneValue(baseValue);
    for (const [key, value] of Object.entries(overrideValue)) {
      merged[key] = mergeValues(baseValue?.[key], value);
    }
    return merged;
  }
  return cloneValue(overrideValue);
}

function readJsonOptional(filePath) {
  if (!pathExists(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readJsonRequired(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJsonSync(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function normalizeProfileId(profileId) {
  return typeof profileId === "string" && profileId.trim() ? profileId.trim() : "default";
}

function readActiveProfile() {
  const payload = readJsonOptional(activeProfilePath) || defaultActiveProfile;
  return {
    active_profile_id: normalizeProfileId(payload.active_profile_id),
    data_layout: payload.data_layout === "nested" ? "nested" : "flat"
  };
}

function applySections(result, sections, override) {
  if (!override || typeof override !== "object") {
    return result;
  }
  for (const section of sections) {
    if (!Object.prototype.hasOwnProperty.call(override, section)) {
      continue;
    }
    result[section] = mergeValues(result[section], override[section]);
  }
  return result;
}

function getProfileDir(profileId) {
  return path.join(profilesRoot, normalizeProfileId(profileId));
}

function getIdentityPath(profileId = getActiveProfileId()) {
  return path.join(getProfileDir(profileId), "identity.json");
}

function getIntegrationsPath(profileId = getActiveProfileId()) {
  return path.join(getProfileDir(profileId), "integrations.json");
}

function getPreferencesPath(profileId = getActiveProfileId()) {
  return path.join(getProfileDir(profileId), "preferences.json");
}

function getDiscoveredPath(profileId = getActiveProfileId()) {
  return path.join(getProfileDir(profileId), "discovered.json");
}

function getActiveProfileId() {
  return readActiveProfile().active_profile_id;
}

function getActiveProfile() {
  return readActiveProfile();
}

function setActiveProfile(profileId, dataLayout = null) {
  const current = readActiveProfile();
  const next = {
    active_profile_id: normalizeProfileId(profileId),
    data_layout: dataLayout === "nested" ? "nested" : current.data_layout
  };
  writeJsonSync(activeProfilePath, next);
  return next;
}

function getDataRoot(activeProfile = readActiveProfile()) {
  if (activeProfile.data_layout === "nested") {
    return path.join(projectRoot, "profiles", activeProfile.active_profile_id, "data");
  }
  return path.join(projectRoot, "data");
}

function resolveDataFile(filename) {
  return path.join(getDataRoot(), filename);
}

function resolveDataDir(dirname) {
  return path.join(getDataRoot(), dirname);
}

function resolveSettingsPath(relativePath) {
  if (!relativePath) {
    return path.resolve(projectRoot, relativePath || "");
  }

  if (path.isAbsolute(relativePath)) {
    return relativePath;
  }

  const normalizedPath = String(relativePath).replace(/\\/g, "/");
  if (normalizedPath.startsWith("data/investigation")) {
    return path.resolve(projectRoot, normalizedPath);
  }

  if (normalizedPath.startsWith("data/")) {
    const subPath = normalizedPath.slice("data/".length);
    const baseName = path.posix.basename(subPath);
    return path.extname(baseName)
      ? resolveDataFile(subPath)
      : resolveDataDir(subPath);
  }

  return path.resolve(projectRoot, relativePath);
}

function listProfiles() {
  const activeProfile = getActiveProfileId();
  const result = new Set(["default", activeProfile]);

  if (pathExists(profilesRoot)) {
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        result.add(entry.name);
      }
    }
  }

  return [...result].sort((left, right) => left.localeCompare(right));
}

function profileExists(profileId) {
  return pathExists(getProfileDir(profileId));
}

function isDefaultProfile(profileId) {
  return normalizeProfileId(profileId) === "default";
}

function isActiveProfile(profileId) {
  return normalizeProfileId(profileId) === getActiveProfileId();
}

function inspectDefaultProfileBindings() {
  const identityPath = getIdentityPath("default");
  const integrationsPath = getIntegrationsPath("default");
  const inspectLink = (targetPath, expectedTarget) => {
    if (!pathExists(targetPath)) {
      return { exists: false, isSymlink: false, target: null, expectedTarget, matchesExpected: false };
    }
    const stats = fs.lstatSync(targetPath);
    const target = stats.isSymbolicLink() ? fs.readlinkSync(targetPath) : null;
    return {
      exists: true,
      isSymlink: stats.isSymbolicLink(),
      target,
      expectedTarget,
      matchesExpected: stats.isSymbolicLink() && target === expectedTarget
    };
  };

  return {
    identity: inspectLink(identityPath, "../../config/identity.json"),
    integrations: inspectLink(integrationsPath, "../../config/integrations.json")
  };
}

function ensureDefaultProfileSymlinks() {
  fs.mkdirSync(getProfileDir("default"), { recursive: true });
  const ensureLink = (targetPath, desiredTarget) => {
    if (pathExists(targetPath)) {
      const stats = fs.lstatSync(targetPath);
      if (stats.isSymbolicLink() && fs.readlinkSync(targetPath) === desiredTarget) {
        return;
      }
      fs.rmSync(targetPath, { force: true });
    }
    fs.symlinkSync(desiredTarget, targetPath);
  };

  ensureLink(getIdentityPath("default"), "../../config/identity.json");
  ensureLink(getIntegrationsPath("default"), "../../config/integrations.json");
}

function getProfileConfig(profileId = getActiveProfileId()) {
  const normalizedProfileId = normalizeProfileId(profileId);
  const settings = readJsonOptional(settingsPath) || {};
  const result = {};
  const profileIdentityPath = getIdentityPath(normalizedProfileId);
  const profileIntegrationsPath = getIntegrationsPath(normalizedProfileId);

  applySections(result, identitySections, settings);
  applySections(result, identitySections, readJsonOptional(configIdentityPath));
  applySections(result, identitySections, readJsonOptional(profileIdentityPath));

  applySections(result, integrationSections, settings);
  applySections(result, integrationSections, readJsonOptional(configIntegrationsPath));
  applySections(result, integrationSections, readJsonOptional(profileIntegrationsPath));
  applySections(result, integrationSections, readJsonOptional(configIntegrationsLocalPath));

  return result;
}

function createProfileFiles(profileId, payload = {}) {
  const normalizedProfileId = normalizeProfileId(profileId);
  const profileDir = getProfileDir(normalizedProfileId);
  fs.mkdirSync(profileDir, { recursive: true });

  if (!pathExists(getIdentityPath(normalizedProfileId))) {
    writeJsonSync(getIdentityPath(normalizedProfileId), payload.identity || {});
  }
  if (!pathExists(getIntegrationsPath(normalizedProfileId))) {
    writeJsonSync(getIntegrationsPath(normalizedProfileId), payload.integrations || {});
  }
  if (!pathExists(getPreferencesPath(normalizedProfileId))) {
    writeJsonSync(getPreferencesPath(normalizedProfileId), payload.preferences || {});
  }

  return profileDir;
}

function migrateDefaultProfileToLocalFiles() {
  const profileDir = getProfileDir("default");
  fs.mkdirSync(profileDir, { recursive: true });

  const migrateOne = (targetPath, sourcePath) => {
    if (pathExists(targetPath)) {
      const stats = fs.lstatSync(targetPath);
      if (!stats.isSymbolicLink()) {
        return false;
      }
      fs.rmSync(targetPath, { force: true });
    }
    fs.copyFileSync(sourcePath, targetPath);
    return true;
  };

  return {
    migratedIdentity: migrateOne(getIdentityPath("default"), configIdentityPath),
    migratedIntegrations: migrateOne(getIntegrationsPath("default"), configIntegrationsPath)
  };
}

function deleteProfileFiles(profileId) {
  const normalizedProfileId = normalizeProfileId(profileId);
  if (isDefaultProfile(normalizedProfileId)) {
    throw new Error("default profile cannot be deleted");
  }
  if (isActiveProfile(normalizedProfileId)) {
    throw new Error("active profile cannot be deleted; switch first");
  }
  const targetDir = getProfileDir(normalizedProfileId);
  if (!pathExists(targetDir)) {
    throw new Error(`profile not found: ${normalizedProfileId}`);
  }
  const realTarget = fs.realpathSync(targetDir);
  const realProfilesRoot = fs.realpathSync(profilesRoot);
  if (!realTarget.startsWith(`${realProfilesRoot}${path.sep}`)) {
    throw new Error("refusing to delete outside profiles root");
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
}

function validateProfileFiles(profileId = getActiveProfileId()) {
  const normalizedProfileId = normalizeProfileId(profileId);
  const activeProfile = getActiveProfile();
  const identityPath = normalizedProfileId === "default" ? getIdentityPath("default") : getIdentityPath(normalizedProfileId);
  const integrationsPath = normalizedProfileId === "default" ? getIntegrationsPath("default") : getIntegrationsPath(normalizedProfileId);
  const effectiveConfig = getProfileConfig(normalizedProfileId);
  const results = [];

  const push = (ok, label, detail = "") => results.push({ ok, label, detail });

  try {
    const identity = readJsonRequired(identityPath);
    push(true, "identity.json exists and valid");
    push(Boolean(identity.auth?.student_id), `auth.student_id: ${identity.auth?.student_id || "missing"}`);
    push(/^\d{8}$/.test(String(identity.auth?.birth_date || "")), "auth.birth_date: 8 digits");
    push(Array.isArray(identity.subjects), `subjects: ${Array.isArray(identity.subjects) ? identity.subjects.length : 0} items`);
  } catch (error) {
    push(false, "identity.json exists and valid", error.message);
  }

  try {
    readJsonRequired(integrationsPath);
    push(true, "integrations.json exists and valid");
    push(Boolean(effectiveConfig.telegram?.bot_token), `telegram.bot_token: ${effectiveConfig.telegram?.bot_token ? "set" : "missing"}`);
    push(Boolean(effectiveConfig.notion?.integration_token), `notion.integration_token: ${effectiveConfig.notion?.integration_token ? "set" : "missing"}`);
    push(Boolean(effectiveConfig.google_calendar?.calendar_id), `google_calendar.calendar_id: ${effectiveConfig.google_calendar?.calendar_id ? "set" : "missing"}`);
  } catch (error) {
    push(false, "integrations.json exists and valid", error.message);
  }

  push(activeProfile.data_layout === "flat", `data_layout: ${activeProfile.data_layout}`);
  push(pathExists(getDataRoot(activeProfile)), "data directory accessible", getDataRoot(activeProfile));

  return results;
}

async function saveDiscovered(profileId = getActiveProfileId(), data = {}) {
  const discoveredPath = getDiscoveredPath(profileId);
  await fsp.mkdir(path.dirname(discoveredPath), { recursive: true });
  await fsp.writeFile(discoveredPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return data;
}

function loadDiscovered(profileId = getActiveProfileId()) {
  return readJsonOptional(getDiscoveredPath(profileId));
}

module.exports = {
  createProfileFiles,
  deleteProfileFiles,
  getActiveProfileId,
  getActiveProfile,
  getProfileConfig,
  getIdentityPath,
  getIntegrationsPath,
  loadDiscovered,
  listProfiles,
  migrateDefaultProfileToLocalFiles,
  profileExists,
  resolveDataDir,
  resolveDataFile,
  resolveSettingsPath,
  saveDiscovered,
  setActiveProfile,
  validateProfileFiles,
  inspectDefaultProfileBindings,
  ensureDefaultProfileSymlinks,
  isDefaultProfile,
  isActiveProfile,
  getProfileDir,
  getPreferencesPath
};
