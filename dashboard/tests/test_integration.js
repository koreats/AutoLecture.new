const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");

const { createServer } = require(path.join(__dirname, "..", "server.js"));
const profileManager = require(path.join(__dirname, "..", "..", "modules", "profile_manager.js"));

let server;
let baseUrl;
let discoveredBackup;

const discoveredPath = path.join(__dirname, "..", "..", "profiles", "default", "discovered.json");

function request(targetPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${targetPath}`, {
      method: options.method || "GET",
      headers: options.body ? { "Content-Type": "application/json" } : {}
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ statusCode: res.statusCode, body, headers: res.headers }));
    });
    req.on("error", reject);
    if (options.body) req.write(JSON.stringify(options.body));
    req.end();
  });
}

async function ensureProfileAbsent(profileId) {
  if (profileManager.profileExists(profileId) && !profileManager.isActiveProfile(profileId)) {
    profileManager.deleteProfileFiles(profileId);
  }
}

test.before(async () => {
  discoveredBackup = await fs.readFile(discoveredPath, "utf8").catch(() => null);
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
  await ensureProfileAbsent("test_d5");
  await request("/api/profile/default/activate", { method: "PUT", body: {} }).catch(() => {});
  if (discoveredBackup !== null) {
    await fs.writeFile(discoveredPath, discoveredBackup, "utf8");
  } else {
    await fs.rm(discoveredPath, { force: true }).catch(() => {});
  }
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test("dashboard integration scenario", async () => {
  const health = JSON.parse((await request("/api/health")).body);
  assert.equal(health.status, "ok");

  const summary = JSON.parse((await request("/api/state/summary")).body);
  assert.ok(Object.prototype.hasOwnProperty.call(summary, "current_week"));
  assert.ok(Object.prototype.hasOwnProperty.call(summary, "total_completed"));

  const progress = JSON.parse((await request("/api/progress")).body);
  assert.equal(progress.subjects.length, 8);
  assert.ok(progress.overall);

  const timeline = JSON.parse((await request("/api/progress/timeline?limit=5")).body);
  assert.ok(timeline.timeline.length <= 5);

  const drift = JSON.parse((await request("/api/drift/summary")).body);
  assert.equal(typeof drift.has_drift, "boolean");

  const profileListBefore = JSON.parse((await request("/api/profile/list")).body);
  assert.ok(profileListBefore.profiles.find((profile) => profile.id === "default"));

  await ensureProfileAbsent("test_d5");
  const created = JSON.parse((await request("/api/profile", {
    method: "POST",
    body: { profile_id: "test_d5", student_id: "88888888", birth_date: "19990101", name: "통합테스트" }
  })).body);
  assert.equal(created.created, true);

  const profileListAfter = JSON.parse((await request("/api/profile/list")).body);
  assert.ok(profileListAfter.profiles.find((profile) => profile.id === "test_d5"));

  const activated = JSON.parse((await request("/api/profile/test_d5/activate", { method: "PUT", body: {} })).body);
  assert.equal(activated.activated, true);
  const activeProfile = JSON.parse((await request("/api/profile")).body);
  assert.equal(activeProfile.active_profile_id, "test_d5");

  await request("/api/profile/default/activate", { method: "PUT", body: {} });
  const restoredProfile = JSON.parse((await request("/api/profile")).body);
  assert.equal(restoredProfile.active_profile_id, "default");

  const deleted = JSON.parse((await request("/api/profile/test_d5", { method: "DELETE" })).body);
  assert.equal(deleted.deleted, true);
  const finalProfiles = JSON.parse((await request("/api/profile/list")).body);
  assert.equal(finalProfiles.profiles.length, 1);

  const layout = JSON.parse((await request("/api/data/layout")).body);
  assert.equal(layout.data_layout, "flat");

  const migrationPlan = JSON.parse((await request("/api/data/migrate", {
    method: "POST",
    body: { target_layout: "nested", term_key: "2025-2", backup: true, dry_run: true }
  })).body);
  assert.equal(migrationPlan.dry_run, true);
  const movedDirs = migrationPlan.plan.dirs_to_move.map((entry) => entry.from);
  for (const forbidden of ["investigation", "logs", "backups", "temp", "audio"]) {
    assert.equal(movedDirs.some((entry) => entry.includes(forbidden)), false);
  }

  const notices = JSON.parse((await request("/api/notices?limit=5")).body);
  assert.ok(Array.isArray(notices.notices));
  assert.ok(notices.pagination);
  const noticesSummary = JSON.parse((await request("/api/notices/summary")).body);
  assert.ok(Object.prototype.hasOwnProperty.call(noticesSummary, "total"));

  const materials = JSON.parse((await request("/api/materials")).body);
  assert.ok(Array.isArray(materials.subjects));
  assert.ok(materials.overall);

  const integrations = JSON.parse((await request("/api/integrations")).body);
  assert.ok(Array.isArray(integrations.services));
  const systemStatus = JSON.parse((await request("/api/system/status")).body);
  assert.ok(systemStatus.orchestrator);
  const logs = JSON.parse((await request("/api/system/logs?limit=3")).body);
  assert.ok(Array.isArray(logs.logs));
  const errors = JSON.parse((await request("/api/system/errors")).body);
  assert.ok(Array.isArray(errors.errors));

  const missingProfile = JSON.parse((await request("/api/profile/nonexistent/validate")).body);
  assert.equal(missingProfile.error.length > 0, true);
  assert.equal(missingProfile.code, "PROFILE_NOT_FOUND");

  const deleteDefault = await request("/api/profile/default", { method: "DELETE" });
  assert.equal(deleteDefault.statusCode, 403);
  const deleteDefaultPayload = JSON.parse(deleteDefault.body);
  assert.equal(deleteDefaultPayload.code, "DEFAULT_PROFILE_DELETE_FORBIDDEN");

  const emptyProfile = await request("/api/profile", { method: "POST", body: {} });
  assert.equal(emptyProfile.statusCode, 400);
  const emptyPayload = JSON.parse(emptyProfile.body);
  assert.equal(emptyPayload.code, "PROFILE_CREATE_INVALID");

  const traversal = await request("/api/system/logs/..%2F..%2Fetc%2Fpasswd");
  assert.ok([400, 404].includes(traversal.statusCode));

  const missingLog = await request("/api/system/logs/nonexistent.log");
  assert.equal(missingLog.statusCode, 404);

  const invalidMigrate = await request("/api/data/migrate", { method: "POST", body: {} });
  assert.equal(invalidMigrate.statusCode, 400);
  const invalidMigratePayload = JSON.parse(invalidMigrate.body);
  assert.equal(invalidMigratePayload.code, "TARGET_LAYOUT_INVALID");

  const root = await request("/");
  assert.equal(root.statusCode, 200);
  assert.match(root.headers["content-type"], /text\/html/);

  const css = await request("/css/style.css");
  assert.equal(css.statusCode, 200);
  const appJs = await request("/js/app.js");
  assert.equal(appJs.statusCode, 200);
  const overviewJs = await request("/js/components/overview.js");
  assert.equal(overviewJs.statusCode, 200);
  const missing = await request("/nonexistent");
  assert.equal(missing.statusCode, 404);
});
