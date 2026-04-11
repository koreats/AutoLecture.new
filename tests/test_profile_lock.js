const assert = require("node:assert/strict");
const fs = require("fs/promises");
const path = require("node:path");
const test = require("node:test");

const profileLock = require(path.join(__dirname, "..", "modules", "profile_lock.js"));

const browserProfilesRoot = path.join(__dirname, "..", "data", "browser_profiles");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createProfileKey(suffix) {
  return `__test_${suffix}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
}

function getLockPath(profileKey) {
  return path.join(browserProfilesRoot, `${profileKey}.lock`);
}

async function cleanupLock(profileKey, handle = null) {
  await profileLock.release(profileKey, handle).catch(() => {});
  await fs.rm(getLockPath(profileKey), { force: true }).catch(() => {});
}

test("acquire creates lock file and isLocked returns true", { concurrency: false }, async () => {
  const profileKey = createProfileKey("lock-create");
  let handle;

  try {
    handle = await profileLock.acquire(profileKey, 2000);
    assert.equal(await profileLock.isLocked(profileKey), true);
    assert.equal(typeof handle?.close, "function");
  } finally {
    await cleanupLock(profileKey, handle);
  }

  assert.equal(await profileLock.isLocked(profileKey), false);
});

test("release removes lock file", { concurrency: false }, async () => {
  const profileKey = createProfileKey("release-removes");
  const handle = await profileLock.acquire(profileKey, 2000);

  await profileLock.release(profileKey, handle);

  assert.equal(await profileLock.isLocked(profileKey), false);
  await fs.access(getLockPath(profileKey)).then(
    () => assert.fail("lock file should be removed after release"),
    () => {}
  );
});

test("second acquire on same key blocks until first release", { concurrency: false }, async () => {
  const profileKey = createProfileKey("blocking");
  const firstHandle = await profileLock.acquire(profileKey, 2000);
  let secondResolved = false;
  let secondHandle;

  try {
    const secondPromise = profileLock.acquire(profileKey, 2500).then((handle) => {
      secondResolved = true;
      secondHandle = handle;
      return handle;
    });

    await sleep(500);
    assert.equal(secondResolved, false);

    await profileLock.release(profileKey, firstHandle);
    await secondPromise;

    assert.equal(secondResolved, true);
    assert.equal(await profileLock.isLocked(profileKey), true);
  } finally {
    await cleanupLock(profileKey, secondHandle);
  }

  assert.equal(await profileLock.isLocked(profileKey), false);
});

test("acquire times out when lock is held", { concurrency: false }, async () => {
  const profileKey = createProfileKey("timeout");
  const firstHandle = await profileLock.acquire(profileKey, 2000);

  try {
    await assert.rejects(
      profileLock.acquire(profileKey, 1500),
      /Timed out/
    );
  } finally {
    await cleanupLock(profileKey, firstHandle);
  }

  assert.equal(await profileLock.isLocked(profileKey), false);
});

test("release with null handle is safe", { concurrency: false }, async () => {
  const profileKey = createProfileKey("null-release");
  await profileLock.release(profileKey, null);
  assert.equal(await profileLock.isLocked(profileKey), false);
});
