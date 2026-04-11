const fs = require("fs");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
const configDir = path.join(projectRoot, "config");
const profilesRoot = path.join(projectRoot, "profiles");
const settingsPath = path.join(configDir, "settings.json");
const activeProfilePath = path.join(configDir, "active_profile.json");
const integrationsLocalPath = path.join(configDir, "integrations.local.json");
const defaultActiveProfile = Object.freeze({
  active_profile_id: "default",
  data_layout: "flat"
});

const sectionGroups = {
  site: ["schedule", "site", "browser", "logging", "retry"],
  identity: ["auth", "subjects", "course", "report"],
  integrations: ["telegram", "notion", "google_calendar", "google_drive", "llm", "whisper"]
};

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

function readJsonRequired(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readJsonOptional(filePath) {
  if (!pathExists(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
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

function applySections(targetConfig, overlay, sections) {
  if (!overlay || typeof overlay !== "object") {
    return targetConfig;
  }
  for (const section of sections) {
    if (!Object.prototype.hasOwnProperty.call(overlay, section)) {
      continue;
    }
    targetConfig[section] = mergeValues(targetConfig[section], overlay[section]);
  }
  return targetConfig;
}

function buildConfig() {
  const activeProfile = readActiveProfile();
  const activeProfileId = activeProfile.active_profile_id;
  const mergedConfig = cloneValue(readJsonRequired(settingsPath));
  const profileDir = path.join(profilesRoot, activeProfileId);

  applySections(mergedConfig, readJsonOptional(path.join(configDir, "site.json")), sectionGroups.site);
  applySections(mergedConfig, readJsonOptional(path.join(configDir, "identity.json")), sectionGroups.identity);
  applySections(mergedConfig, readJsonOptional(path.join(configDir, "integrations.json")), sectionGroups.integrations);
  applySections(mergedConfig, readJsonOptional(path.join(profileDir, "identity.json")), sectionGroups.identity);
  applySections(mergedConfig, readJsonOptional(path.join(profileDir, "integrations.json")), sectionGroups.integrations);
  applySections(mergedConfig, readJsonOptional(integrationsLocalPath), sectionGroups.integrations);

  return mergedConfig;
}

const exportedConfig = {};

function reload() {
  const nextConfig = buildConfig();
  for (const key of Object.keys(exportedConfig)) {
    delete exportedConfig[key];
  }
  Object.assign(exportedConfig, nextConfig);
  return exportedConfig;
}

Object.defineProperty(exportedConfig, "reload", {
  value: reload,
  enumerable: false,
  configurable: false,
  writable: false
});

reload();

module.exports = exportedConfig;
