const assert = require("node:assert/strict");
const fs = require("fs/promises");
const path = require("node:path");
const test = require("node:test");

const stateManager = require(path.join(__dirname, "..", "modules", "state_manager.js"));

const statePath = stateManager.getStatePath();
let backupContent = null;

test.before(async () => {
  try {
    backupContent = await fs.readFile(statePath, "utf8");
  } catch {
    backupContent = null;
  }
});

test.after(async () => {
  if (backupContent !== null) {
    await fs.writeFile(statePath, backupContent, "utf8");
  } else {
    await fs.rm(statePath, { force: true }).catch(() => {});
  }
});

test("createDefaultState returns expected shape", { concurrency: false }, async () => {
  const state = stateManager.createDefaultState();

  assert.equal(state.status, "idle");
  assert.equal(state.current_subject, null);
  assert.equal(state.current_lecture, null);
  assert.deepEqual(state.completed, []);
  assert.equal(state.last_error, null);
  assert.equal(state.lanes, null);
  assert.equal(typeof state.updated_at, "string");
});

test("load returns default state when file missing", { concurrency: false }, async () => {
  await fs.rm(statePath, { force: true }).catch(() => {});

  const state = await stateManager.load();

  assert.equal(state.status, "idle");
  assert.equal(state.lanes, null);
  assert.deepEqual(state.completed, []);
});

test("save and load roundtrip preserves data", { concurrency: false }, async () => {
  await stateManager.save({
    status: "running",
    current_subject: "test",
    completed: [],
    lanes: null
  });

  const state = await stateManager.load();

  assert.equal(state.status, "running");
  assert.equal(state.current_subject, "test");
  assert.equal(state.lanes, null);
});

test("update merges patch into existing state", { concurrency: false }, async () => {
  await stateManager.save(stateManager.createDefaultState());
  await stateManager.update({ current_stage: "whisper" });

  const state = await stateManager.load();

  assert.equal(state.current_stage, "whisper");
  assert.equal(state.status, "idle");
});

test("getCurrentWeek prefers explicit week then state", { concurrency: false }, async () => {
  await stateManager.save({
    ...stateManager.createDefaultState(),
    current_week: 11
  });

  assert.equal(await stateManager.getCurrentWeek(), 11);
  assert.equal(await stateManager.getCurrentWeek(3), 3);
});

test("addCompleted appends to completed array", { concurrency: false }, async () => {
  await stateManager.save(stateManager.createDefaultState());
  await stateManager.addCompleted({ subject: "테스트", lecture: 1 });

  const state = await stateManager.load();

  assert.equal(state.completed.length, 1);
  assert.equal(state.completed[0].subject, "테스트");
  assert.equal(state.completed[0].lecture, 1);
  assert.equal(typeof state.completed[0].completed_at, "string");
});

test("updateLane creates lane entry with legacy sync", { concurrency: false }, async () => {
  await stateManager.save(stateManager.createDefaultState());
  await stateManager.updateLane("playback", { status: "running", current_subject: "과목A" });

  const state = await stateManager.load();

  assert.equal(state.lanes.playback.status, "running");
  assert.equal(state.lanes.playback.current_subject, "과목A");
  assert.equal(state.current_subject, "과목A");
});

test("updateLane failure writes last_error", { concurrency: false }, async () => {
  await stateManager.save(stateManager.createDefaultState());
  await stateManager.updateLane("worker", { status: "failed", error: "download timeout" });

  const state = await stateManager.load();

  assert.equal(state.last_error, "worker: download timeout");
  assert.equal(state.lanes.worker.status, "failed");
  assert.equal(state.lanes.worker.error, "download timeout");
});

test("enqueueMutation serializes concurrent writes", { concurrency: false }, async () => {
  await stateManager.save({
    ...stateManager.createDefaultState(),
    completed: [{ subject: "기준", lecture: 0, completed_at: new Date().toISOString() }]
  });

  await Promise.all(
    Array.from({ length: 10 }, (_, index) => stateManager.update({ current_stage: `stage-${index}` }))
  );

  const raw = await fs.readFile(statePath, "utf8");
  const parsed = JSON.parse(raw);
  const state = await stateManager.load();

  assert.match(parsed.current_stage, /^stage-\d+$/);
  assert.match(state.current_stage, /^stage-\d+$/);
  assert.equal(Array.isArray(state.completed), true);
  assert.equal(state.completed.length, 1);
  assert.equal(state.completed[0].subject, "기준");
});
