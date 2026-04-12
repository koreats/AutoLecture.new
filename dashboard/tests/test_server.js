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
    const requestHandle = http.request(`${baseUrl}${targetPath}`, {
      method: options.method || "GET",
      headers: options.body ? { "Content-Type": "application/json" } : {}
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => {
        resolve({
          statusCode: response.statusCode,
          headers: response.headers,
          body
        });
      });
    });
    requestHandle.on("error", reject);
    if (options.body) {
      requestHandle.write(JSON.stringify(options.body));
    }
    requestHandle.end();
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
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
  await ensureProfileAbsent("test_d2");
  if (discoveredBackup !== null) {
    await fs.writeFile(discoveredPath, discoveredBackup, "utf8");
  } else {
    await fs.rm(discoveredPath, { force: true }).catch(() => {});
  }

  if (!server) {
    return;
  }
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
});

test("GET /api/health returns ok payload", async () => {
  const response = await request("/api/health");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.status, "ok");
  assert.equal(typeof payload.uptime, "number");
  assert.ok(payload.version);
});

test("GET /api/progress returns progress matrix", async () => {
  const response = await request("/api/progress");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Array.isArray(payload.subjects), true);
  assert.ok(payload.subjects.length >= 1);
  assert.ok(payload.overall);
});

test("GET /api/progress/:subjectId returns subject detail", async () => {
  const response = await request("/api/progress/subj_01");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.id, "subj_01");
  assert.equal(payload.name, "노인복지론");
});

test("GET /api/progress/weekly/:weekNo returns weekly progress", async () => {
  const response = await request("/api/progress/weekly/7");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.week, 7);
  assert.equal(Array.isArray(payload.subjects), true);
});

test("GET /api/progress/timeline returns timeline entries", async () => {
  const response = await request("/api/progress/timeline?limit=5");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Array.isArray(payload.timeline), true);
  assert.ok(payload.timeline.length <= 5);
  assert.equal(typeof payload.total, "number");
});

test("GET /api/profile returns active profile detail", async () => {
  const response = await request("/api/profile");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.active_profile_id, "default");
  assert.equal(typeof payload.identity, "object");
});

test("GET /api/profile/list returns profiles", async () => {
  const response = await request("/api/profile/list");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Array.isArray(payload.profiles), true);
  assert.ok(payload.profiles.find((profile) => profile.id === "default"));
});

test("profile CRUD cycle create -> validate -> drift -> delete", async () => {
  await ensureProfileAbsent("test_d2");

  const createResponse = await request("/api/profile", {
    method: "POST",
    body: {
      profile_id: "test_d2",
      student_id: "99999999",
      birth_date: "20000101",
      name: "테스트"
    }
  });
  assert.equal(createResponse.statusCode, 201);
  const created = JSON.parse(createResponse.body);
  assert.equal(created.created, true);

  const listResponse = await request("/api/profile/list");
  const listed = JSON.parse(listResponse.body);
  assert.ok(listed.profiles.find((profile) => profile.id === "test_d2"));

  const validateResponse = await request("/api/profile/test_d2/validate");
  assert.equal(validateResponse.statusCode, 200);
  const validation = JSON.parse(validateResponse.body);
  assert.equal(typeof validation.valid, "boolean");

  const driftResponse = await request("/api/profile/test_d2/drift");
  assert.equal(driftResponse.statusCode, 200);
  const drift = JSON.parse(driftResponse.body);
  assert.ok(Object.prototype.hasOwnProperty.call(drift, "drift"));

  const deleteResponse = await request("/api/profile/test_d2", { method: "DELETE" });
  assert.equal(deleteResponse.statusCode, 200);
  const deleted = JSON.parse(deleteResponse.body);
  assert.equal(deleted.deleted, true);
});

test("GET /api/data/layout returns layout metadata", async () => {
  const response = await request("/api/data/layout");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.ok(payload.data_layout);
  assert.ok(payload.data_stats);
});

test("GET /api/data/terms returns term list", async () => {
  const response = await request("/api/data/terms");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Array.isArray(payload.terms), true);
  assert.ok(payload.terms.length >= 1);
});

test("POST /api/data/migrate dry-run excludes non-migrated dirs", async () => {
  const response = await request("/api/data/migrate", {
    method: "POST",
    body: {
      target_layout: "nested",
      term_key: "2025-2",
      backup: true,
      dry_run: true
    }
  });
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.dry_run, true);
  const movedDirs = payload.plan.dirs_to_move.map((entry) => entry.from);
  assert.equal(movedDirs.some((entry) => entry.includes("investigation")), false);
  assert.equal(movedDirs.some((entry) => entry.includes("logs")), false);
  assert.equal(movedDirs.some((entry) => entry.includes("backups")), false);
  assert.equal(movedDirs.some((entry) => entry.includes("temp")), false);
  assert.equal(movedDirs.some((entry) => entry.includes("audio")), false);
});

test("PUT /api/data/term-key persists manual term key", async () => {
  const response = await request("/api/data/term-key", {
    method: "PUT",
    body: { term_key: "2025-2", label: "2025학년도 2학기" }
  });
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.term_key, "2025-2");
});

test("GET /api/notices returns paginated notices", async () => {
  const response = await request("/api/notices?limit=3");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.notices.length, 3);
  assert.equal(typeof payload.pagination.total, "number");
});

test("GET /api/notices/summary returns weekly summary", async () => {
  const response = await request("/api/notices/summary");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(typeof payload.total, "number");
  assert.equal(typeof payload.high_importance_count, "number");
});

test("GET /api/materials returns grouped materials", async () => {
  const response = await request("/api/materials");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Array.isArray(payload.subjects), true);
  assert.ok(payload.overall);
});

test("GET /api/integrations returns integration statuses", async () => {
  const response = await request("/api/integrations");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Array.isArray(payload.services), true);
  assert.ok(payload.services.find((service) => service.id === "telegram"));
});

test("GET /api/system/status returns orchestrator/server/data state", async () => {
  const response = await request("/api/system/status");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.ok(payload.orchestrator);
  assert.ok(payload.server);
  assert.ok(payload.data);
});

test("GET /api/system/logs returns recent logs", async () => {
  const response = await request("/api/system/logs?limit=5");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Array.isArray(payload.logs), true);
  assert.ok(payload.logs.length <= 5);
  assert.equal(typeof payload.total, "number");
});

test("GET /api/system/logs/:filename returns bounded lines", async () => {
  const listed = JSON.parse((await request("/api/system/logs?limit=1")).body);
  const filename = listed.logs[0].filename;
  const response = await request(`/api/system/logs/${encodeURIComponent(filename)}?lines=5`);
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.filename, filename);
  assert.ok(payload.lines.length <= 5);
});

test("GET /api/system/errors returns aggregated errors", async () => {
  const response = await request("/api/system/errors");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Array.isArray(payload.errors), true);
});

test("GET /api/drift/summary returns drift summary", async () => {
  const response = await request("/api/drift/summary");
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.equal(typeof payload.has_drift, "boolean");
  assert.equal(typeof payload.drift_count, "number");
});

test("GET /api/system/logs/:filename blocks path traversal", async () => {
  const response = await request("/api/system/logs/../../config/settings.json?lines=5");
  assert.ok([400, 404].includes(response.statusCode));
});

test("GET / returns dashboard html", async () => {
  const response = await request("/");
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"], /text\/html/);
  assert.match(response.body, /AutoLecture Dashboard/);
});

test("GET /css/style.css serves stylesheet", async () => {
  const response = await request("/css/style.css");
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"], /text\/css/);
  assert.match(response.body, /integration-grid/);
});

test("GET /nonexistent returns 404", async () => {
  const response = await request("/nonexistent");
  assert.equal(response.statusCode, 404);
});
