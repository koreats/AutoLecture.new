const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const profileManager = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const projectRoot = path.join(__dirname, "..");

test("getActiveProfileId returns default", () => {
  assert.equal(profileManager.getActiveProfileId(), "default");
});

test("resolveDataFile points to flat data layout", () => {
  assert.equal(
    profileManager.resolveDataFile("state.json"),
    path.join(projectRoot, "data", "state.json")
  );
});

test("resolveDataDir points to flat data layout", () => {
  assert.equal(
    profileManager.resolveDataDir("notes"),
    path.join(projectRoot, "data", "notes")
  );
});

test("listProfiles includes default", () => {
  assert.equal(profileManager.listProfiles().includes("default"), true);
});

test("getProfileConfig returns identity/integration sections", () => {
  const config = profileManager.getProfileConfig("default");
  assert.equal(Boolean(config.auth), true);
  assert.equal(Array.isArray(config.subjects), true);
});

test("resolveSettingsPath maps data paths through active profile data root", () => {
  assert.equal(
    profileManager.resolveSettingsPath("data/audio"),
    path.join(projectRoot, "data", "audio")
  );
  assert.equal(
    profileManager.resolveSettingsPath("data/materials_history.json"),
    path.join(projectRoot, "data", "materials_history.json")
  );
});

test("resolveSettingsPath keeps global investigation and config paths project-relative", () => {
  assert.equal(
    profileManager.resolveSettingsPath("data/investigation"),
    path.join(projectRoot, "data", "investigation")
  );
  assert.equal(
    profileManager.resolveSettingsPath("config/selectors.json"),
    path.join(projectRoot, "config", "selectors.json")
  );
});
