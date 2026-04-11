const assert = require("node:assert/strict");
const fs = require("fs/promises");
const path = require("node:path");
const test = require("node:test");

const { migrateProfiles } = require(path.join(__dirname, "..", "modules", "profile_migrator.js"));

const browserProfilesRoot = path.join(__dirname, "..", "data", "browser_profiles");
const legacyLockPath = path.join(__dirname, "..", "data", "browser_profile.lock");

let legacyLockBackup = null;

test.before(async () => {
  try {
    legacyLockBackup = await fs.readFile(legacyLockPath);
  } catch {
    legacyLockBackup = null;
  }
});

test.after(async () => {
  if (legacyLockBackup !== null) {
    await fs.writeFile(legacyLockPath, legacyLockBackup);
  } else {
    await fs.rm(legacyLockPath, { force: true }).catch(() => {});
  }
});

test("migrateProfiles returns skip result when browser_profiles exists", { concurrency: false }, async () => {
  await fs.access(browserProfilesRoot);

  const result = await migrateProfiles();

  assert.equal(result.migrated, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "browser_profiles already exists");
});

test("migrateProfiles is idempotent (safe to call multiple times)", { concurrency: false }, async () => {
  const first = await migrateProfiles();
  const second = await migrateProfiles();

  assert.equal(first.migrated, false);
  assert.equal(first.skipped, true);
  assert.equal(second.migrated, false);
  assert.equal(second.skipped, true);
});

test("exported function exists and returns expected shape", { concurrency: false }, async () => {
  assert.equal(typeof migrateProfiles, "function");

  const result = await migrateProfiles();
  assert.equal(typeof result, "object");
  assert.equal(typeof result.playbackPath, "string");
  assert.equal(typeof result.workerPath, "string");
});

test("migration result includes playbackPath and workerPath", { concurrency: false }, async () => {
  const result = await migrateProfiles();

  assert.match(result.playbackPath, /browser_profiles/);
  assert.match(result.workerPath, /browser_profiles/);
});
