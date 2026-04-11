const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");

const projectRoot = path.join(__dirname, "..");
const cliPath = path.join(projectRoot, "scripts", "profile_cli.js");
const activeProfilePath = path.join(projectRoot, "config", "active_profile.json");
const integrationsLocalPath = path.join(projectRoot, "config", "integrations.local.json");

function runCli(args) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd: projectRoot,
    encoding: "utf8"
  });
}

function cleanupTestProfile(profileId) {
  const profileDir = path.join(projectRoot, "profiles", profileId);
  fs.rmSync(profileDir, { recursive: true, force: true });
}

function createProfileId() {
  return `testuser_cli_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

let originalIntegrationsLocal = null;

test.beforeEach(() => {
  fs.writeFileSync(activeProfilePath, `${JSON.stringify({ active_profile_id: "default", data_layout: "flat" }, null, 2)}\n`, "utf8");
  originalIntegrationsLocal = fs.existsSync(integrationsLocalPath)
    ? fs.readFileSync(integrationsLocalPath, "utf8")
    : null;
  fs.writeFileSync(integrationsLocalPath, `${JSON.stringify({
    telegram: { bot_token: "dummy-telegram-token" },
    notion: { integration_token: "dummy-notion-token" }
  }, null, 2)}\n`, "utf8");
});

test.afterEach(() => {
  fs.writeFileSync(activeProfilePath, `${JSON.stringify({ active_profile_id: "default", data_layout: "flat" }, null, 2)}\n`, "utf8");
  if (originalIntegrationsLocal == null) {
    fs.rmSync(integrationsLocalPath, { force: true });
  } else {
    fs.writeFileSync(integrationsLocalPath, originalIntegrationsLocal, "utf8");
  }
});

test("list marks default as active", { concurrency: false }, () => {
  const output = runCli(["list"]);
  assert.match(output, /Profiles:/);
  assert.match(output, /\* default \(active\)/);
});

test("create non-interactive creates profile files", { concurrency: false }, () => {
  const profileId = createProfileId();
  try {
  const output = runCli([
    "create",
    profileId,
    "--non-interactive=true",
    "--student-id=99999999",
    "--birth-date=20000101",
    "--name=테스트",
    "--no-activate"
  ]);
  assert.match(output, /Created:/);
  assert.equal(fs.existsSync(path.join(projectRoot, "profiles", profileId, "identity.json")), true);
  assert.equal(fs.existsSync(path.join(projectRoot, "profiles", profileId, "integrations.json")), true);
  assert.equal(fs.existsSync(path.join(projectRoot, "profiles", profileId, "preferences.json")), true);
  } finally {
    cleanupTestProfile(profileId);
  }
});

test("switch updates active_profile", { concurrency: false }, () => {
  const profileId = createProfileId();
  try {
  runCli([
    "create",
    profileId,
    "--non-interactive=true",
    "--student-id=99999999",
    "--birth-date=20000101",
    "--name=테스트",
    "--no-activate"
  ]);
  assert.equal(fs.existsSync(path.join(projectRoot, "profiles", profileId)), true);
  const output = runCli(["switch", profileId]);
  const active = JSON.parse(fs.readFileSync(activeProfilePath, "utf8"));
  assert.match(output, new RegExp(`Switched active profile: default → ${profileId}`));
  assert.equal(active.active_profile_id, profileId);
  } finally {
    fs.writeFileSync(activeProfilePath, `${JSON.stringify({ active_profile_id: "default", data_layout: "flat" }, null, 2)}\n`, "utf8");
    cleanupTestProfile(profileId);
  }
});

test("validate passes for default profile", { concurrency: false }, () => {
  const output = runCli(["validate"]);
  assert.match(output, /Validation passed\./);
});

test("detect reports missing discovery data", { concurrency: false }, () => {
  const output = runCli(["detect"]);
  assert.match(output, /No detection data\. Run orchestrator to detect\./);
});

test("delete rejects default profile", { concurrency: false }, () => {
  assert.throws(
    () => runCli(["delete", "default", "--force=true"]),
    /default profile cannot be deleted/
  );
});
