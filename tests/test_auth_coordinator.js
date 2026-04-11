const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const coordinatorPath = path.join(__dirname, "..", "modules", "auth_coordinator.js");

function loadFreshCoordinator() {
  delete require.cache[require.resolve(coordinatorPath)];
  return require(coordinatorPath);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("waitForAuth returns immediately when refresh is not active", { concurrency: false }, async () => {
  const coordinator = loadFreshCoordinator();

  const startedAt = Date.now();
  const result = await coordinator.waitForAuth(50);

  assert.equal(result.waited, false);
  assert.equal(result.refreshedAt, null);
  assert.ok(Date.now() - startedAt < 25);
  assert.deepEqual(coordinator.getStatus(), {
    refreshing: false,
    waitersCount: 0,
    lastRefreshAt: null
  });
});

test("waitForAuth waits for completeRefresh while refreshing", { concurrency: false }, async () => {
  const coordinator = loadFreshCoordinator();
  coordinator.startRefresh();

  const workerPromise = coordinator.waitForAuth(500);
  await sleep(50);
  coordinator.completeRefresh();

  const result = await workerPromise;
  assert.equal(result.waited, true);
  assert.ok(result.refreshedAt);
  assert.deepEqual(coordinator.getStatus(), {
    refreshing: false,
    waitersCount: 0,
    lastRefreshAt: result.refreshedAt
  });
});

test("failRefresh rejects waiting workers", { concurrency: false }, async () => {
  const coordinator = loadFreshCoordinator();
  coordinator.startRefresh();

  const failure = new Error("login failed");
  const workerPromise = coordinator.waitForAuth(500);
  await sleep(20);
  coordinator.failRefresh(failure);

  await assert.rejects(workerPromise, failure);
  assert.deepEqual(coordinator.getStatus(), {
    refreshing: false,
    waitersCount: 0,
    lastRefreshAt: null
  });
});

test("waitForAuth times out and removes the waiter", { concurrency: false }, async () => {
  const coordinator = loadFreshCoordinator();
  coordinator.startRefresh();

  await assert.rejects(
    coordinator.waitForAuth(40),
    /Auth refresh wait timed out after 40ms/
  );

  assert.equal(coordinator.getStatus().waitersCount, 0);
  coordinator.failRefresh(new Error("cleanup"));
  assert.equal(coordinator.getStatus().refreshing, false);
});

test("completeRefresh resolves multiple waiters together", { concurrency: false }, async () => {
  const coordinator = loadFreshCoordinator();
  coordinator.startRefresh();

  const waiters = [
    coordinator.waitForAuth(500),
    coordinator.waitForAuth(500),
    coordinator.waitForAuth(500)
  ];

  await sleep(30);
  coordinator.completeRefresh();

  const results = await Promise.all(waiters);
  assert.equal(results.length, 3);
  assert.ok(results.every((entry) => entry.waited === true));
  assert.equal(new Set(results.map((entry) => entry.refreshedAt)).size, 1);
  assert.equal(coordinator.getStatus().waitersCount, 0);
});

test("duplicate startRefresh calls are idempotent", { concurrency: false }, async () => {
  const coordinator = loadFreshCoordinator();

  assert.equal(coordinator.startRefresh(), true);
  assert.equal(coordinator.startRefresh(), false);
  assert.deepEqual(coordinator.getStatus(), {
    refreshing: true,
    waitersCount: 0,
    lastRefreshAt: null
  });

  coordinator.completeRefresh();
  assert.equal(coordinator.getStatus().refreshing, false);
  assert.ok(coordinator.getStatus().lastRefreshAt);
});

test("manual integration scenario: playback starts refresh and worker waits until completion", { concurrency: false }, async () => {
  const coordinator = loadFreshCoordinator();

  coordinator.startRefresh();
  const workerPromise = coordinator.waitForAuth(500);

  setTimeout(() => {
    coordinator.completeRefresh();
  }, 200);

  const startedAt = Date.now();
  const result = await workerPromise;
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.waited, true);
  assert.ok(result.refreshedAt);
  assert.ok(elapsedMs >= 150);
  assert.ok(elapsedMs < 450);
});
