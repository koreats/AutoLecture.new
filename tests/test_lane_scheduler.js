const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const schedulerPath = path.join(__dirname, "..", "modules", "lane_scheduler.js");

function loadFreshScheduler() {
  delete require.cache[require.resolve(schedulerPath)];
  return require(schedulerPath);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createBaseParams(overrides = {}) {
  return {
    weekNo: 7,
    dryRun: false,
    allowAutoLogin: true,
    sendTelegram: true,
    expectedLectureCount: 6,
    runPlaybackFn: async () => ({
      ok: true,
      weekNo: 7,
      totalPlayedCount: 6,
      totalSkippedCount: 0,
      totalFailedCount: 0,
      failures: [],
      missingLectures: [],
      elapsedMs: 0,
      runLogPath: null
    }),
    runDownloadFn: async () => ({ ok: true, success_count: 6, failure_count: 0, results: [], failures: [] }),
    runWhisperFn: async () => ({ ok: true, file_count: 6, saved_count: 6 }),
    runNotesFn: async () => ({ ok: true, successCount: 6, failureCount: 0, failures: [], notesUrl: null, uploadResults: [], bySubject: [] }),
    runNoticesFn: async () => ({ ok: true, newNoticeCount: 0, importantCount: 0, noticesPageUrl: null, calendarSummary: [], calendarResults: [] }),
    runMaterialsFn: async () => ({ ok: true, newMaterialCount: 0, indexedCount: 0, driveUploadedCount: 0, materialsPageUrl: null, collected: [] }),
    logStageFn: async () => {},
    updateStateFn: async () => {},
    ...overrides
  };
}

test("playback and worker lanes start in parallel", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();
  const starts = {};

  const params = createBaseParams({
    runPlaybackFn: async () => {
      starts.playback = Date.now();
      await sleep(80);
      return {
        ok: true,
        weekNo: 7,
        totalPlayedCount: 6,
        totalSkippedCount: 0,
        totalFailedCount: 0,
        failures: [],
        missingLectures: [],
        elapsedMs: 80,
        runLogPath: null
      };
    },
    runDownloadFn: async () => {
      starts.workerDownload = Date.now();
      await sleep(40);
      return { ok: true, success_count: 6, failure_count: 0, results: [], failures: [] };
    }
  });

  const result = await scheduler.run(params);

  assert.ok(starts.playback);
  assert.ok(starts.workerDownload);
  assert.ok(Math.abs(starts.playback - starts.workerDownload) < 100);
  assert.ok(result.laneTimings.total_ms >= 80);
});

test("worker lane tasks execute sequentially", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();
  const order = [];

  const params = createBaseParams({
    runDownloadFn: async () => {
      order.push("download:start");
      await sleep(20);
      order.push("download:end");
      return { ok: true, success_count: 6, failure_count: 0, results: [], failures: [] };
    },
    runWhisperFn: async () => {
      order.push("whisper:start");
      await sleep(20);
      order.push("whisper:end");
      return { ok: true, file_count: 6, saved_count: 6 };
    },
    runNotesFn: async () => {
      order.push("notes:start");
      await sleep(20);
      order.push("notes:end");
      return { ok: true, successCount: 6, failureCount: 0, failures: [], notesUrl: null, uploadResults: [], bySubject: [] };
    },
    runNoticesFn: async () => {
      order.push("notices:start");
      await sleep(20);
      order.push("notices:end");
      return { ok: true, newNoticeCount: 1, importantCount: 0, noticesPageUrl: null, calendarSummary: [], calendarResults: [] };
    },
    runMaterialsFn: async () => {
      order.push("materials:start");
      await sleep(20);
      order.push("materials:end");
      return { ok: true, newMaterialCount: 1, indexedCount: 1, driveUploadedCount: 0, materialsPageUrl: null, collected: [] };
    }
  });

  await scheduler.run(params);

  assert.deepEqual(order, [
    "download:start",
    "download:end",
    "whisper:start",
    "whisper:end",
    "notes:start",
    "notes:end",
    "notices:start",
    "notices:end",
    "materials:start",
    "materials:end"
  ]);
});

test("playback failure does not stop worker lane", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();
  const workerCalls = [];

  const params = createBaseParams({
    runPlaybackFn: async () => {
      await sleep(10);
      throw new Error("playback crashed");
    },
    runDownloadFn: async () => {
      workerCalls.push("download");
      return { ok: true, success_count: 1, failure_count: 0, results: [], failures: [] };
    },
    runNoticesFn: async () => {
      workerCalls.push("notices");
      return { ok: true, newNoticeCount: 0, importantCount: 0, noticesPageUrl: null, calendarSummary: [], calendarResults: [] };
    },
    runMaterialsFn: async () => {
      workerCalls.push("materials");
      return { ok: true, newMaterialCount: 0, indexedCount: 0, driveUploadedCount: 0, materialsPageUrl: null, collected: [] };
    }
  });

  const result = await scheduler.run(params);

  assert.equal(result.playbackResult.ok, false);
  assert.equal(result.playbackResult.error, "playback crashed");
  assert.deepEqual(workerCalls, ["download", "notices", "materials"]);
  assert.equal(result.workerResults.download.ok, true);
  assert.equal(result.workerResults.notices.ok, true);
  assert.equal(result.workerResults.materials.ok, true);
});

test("worker task failure does not stop later worker tasks", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();
  const order = [];

  const params = createBaseParams({
    runDownloadFn: async () => {
      order.push("download");
      throw new Error("download failed");
    },
    runNoticesFn: async () => {
      order.push("notices");
      return { ok: true, newNoticeCount: 2, importantCount: 1, noticesPageUrl: null, calendarSummary: [], calendarResults: [] };
    },
    runMaterialsFn: async () => {
      order.push("materials");
      return { ok: true, newMaterialCount: 3, indexedCount: 3, driveUploadedCount: 0, materialsPageUrl: null, collected: [] };
    }
  });

  const result = await scheduler.run(params);

  assert.deepEqual(order, ["download", "notices", "materials"]);
  assert.equal(result.workerResults.download.ok, false);
  assert.equal(result.workerResults.download.error, "download failed");
  assert.equal(result.workerResults.notices.ok, true);
  assert.equal(result.workerResults.materials.ok, true);
});

test("whisper runs after download in worker lane", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();
  const order = [];

  const params = createBaseParams({
    runDownloadFn: async () => {
      order.push("download:start");
      await sleep(10);
      order.push("download:end");
      return { ok: true, success_count: 6, failure_count: 0, results: [], failures: [] };
    },
    runWhisperFn: async () => {
      order.push("whisper:start");
      await sleep(10);
      order.push("whisper:end");
      return { ok: true, file_count: 6, saved_count: 6 };
    }
  });

  await scheduler.run(params);

  assert.ok(order.indexOf("download:end") !== -1);
  assert.ok(order.indexOf("whisper:start") !== -1);
  assert.ok(order.indexOf("download:end") < order.indexOf("whisper:start"));
});

test("whisper skips when download fails", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();
  const order = [];
  let whisperCalls = 0;

  const params = createBaseParams({
    runDownloadFn: async () => {
      order.push("download");
      throw new Error("download failed");
    },
    runWhisperFn: async () => {
      whisperCalls += 1;
      order.push("whisper");
      return { ok: true, file_count: 6, saved_count: 6 };
    },
    runNotesFn: async () => {
      order.push("notes");
      return { ok: true, successCount: 6, failureCount: 0, failures: [], notesUrl: null, uploadResults: [], bySubject: [] };
    },
    runNoticesFn: async () => {
      order.push("notices");
      return { ok: true, newNoticeCount: 2, importantCount: 1, noticesPageUrl: null, calendarSummary: [], calendarResults: [] };
    },
    runMaterialsFn: async () => {
      order.push("materials");
      return { ok: true, newMaterialCount: 3, indexedCount: 3, driveUploadedCount: 0, materialsPageUrl: null, collected: [] };
    }
  });

  const result = await scheduler.run(params);

  assert.equal(whisperCalls, 0);
  assert.equal(result.workerResults.download.ok, false);
  assert.match(result.workerResults.whisper.error, /Download failed/);
  assert.equal(result.workerResults.whisper.ok, false);
  assert.match(result.workerResults.notes.error, /Whisper stage failed/);
  assert.equal(result.workerResults.notes.ok, false);
  assert.equal(result.workerResults.notices.ok, true);
  assert.equal(result.workerResults.materials.ok, true);
  assert.deepEqual(order, ["download", "notices", "materials"]);
});

test("notes runs after whisper and before notices", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();
  const order = [];

  const params = createBaseParams({
    runDownloadFn: async () => {
      order.push("download:start");
      await sleep(5);
      order.push("download:end");
      return { ok: true, success_count: 6, failure_count: 0, results: [], failures: [] };
    },
    runWhisperFn: async () => {
      order.push("whisper:start");
      await sleep(5);
      order.push("whisper:end");
      return { ok: true, file_count: 6, saved_count: 6 };
    },
    runNotesFn: async () => {
      order.push("notes:start");
      await sleep(5);
      order.push("notes:end");
      return { ok: true, successCount: 6, failureCount: 0, failures: [], notesUrl: null, uploadResults: [], bySubject: [] };
    },
    runNoticesFn: async () => {
      order.push("notices:start");
      await sleep(5);
      order.push("notices:end");
      return { ok: true, newNoticeCount: 1, importantCount: 0, noticesPageUrl: null, calendarSummary: [], calendarResults: [] };
    }
  });

  await scheduler.run(params);

  assert.ok(order.indexOf("whisper:end") < order.indexOf("notes:start"));
  assert.ok(order.indexOf("notes:start") < order.indexOf("notes:end"));
  assert.ok(order.indexOf("notes:end") < order.indexOf("notices:start"));
});

test("dry-run simulates playback/download and preserves worker dry-run calls for notices/materials", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();
  let playbackCalls = 0;
  let downloadCalls = 0;
  const dryRunFlags = [];

  const params = createBaseParams({
    dryRun: true,
    runPlaybackFn: async () => {
      playbackCalls += 1;
      return { ok: true };
    },
    runDownloadFn: async () => {
      downloadCalls += 1;
      return { ok: true };
    },
    runNoticesFn: async (options) => {
      dryRunFlags.push(["notices", options.dryRun, options.profileKey, options.owner]);
      return { ok: true, dryRun: true, newNoticeCount: 0, importantCount: 0, noticesPageUrl: null, calendarSummary: [], calendarResults: [] };
    },
    runMaterialsFn: async (options) => {
      dryRunFlags.push(["materials", options.dryRun, options.profileKey, options.owner]);
      return { ok: true, dryRun: true, newMaterialCount: 0, indexedCount: 0, driveUploadedCount: 0, materialsPageUrl: null, collected: [] };
    }
  });

  const result = await scheduler.run(params);

  assert.equal(playbackCalls, 0);
  assert.equal(downloadCalls, 0);
  assert.equal(result.playbackResult.ok, true);
  assert.equal(result.playbackResult.totalPlayedCount, 6);
  assert.deepEqual(dryRunFlags, [
    ["notices", true, "worker", "worker"],
    ["materials", true, "worker", "worker"]
  ]);
});

test("laneTimings include total/playback/worker timing structures", { concurrency: false }, async () => {
  const scheduler = loadFreshScheduler();

  const result = await scheduler.run(createBaseParams({
    runPlaybackFn: async () => {
      await sleep(25);
      return {
        ok: true,
        weekNo: 7,
        totalPlayedCount: 1,
        totalSkippedCount: 0,
        totalFailedCount: 0,
        failures: [],
        missingLectures: [],
        elapsedMs: 25,
        runLogPath: null
      };
    },
    runDownloadFn: async () => {
      await sleep(10);
      return { ok: true, success_count: 1, failure_count: 0, results: [], failures: [] };
    },
    runNoticesFn: async () => ({ ok: true, newNoticeCount: 0, importantCount: 0, noticesPageUrl: null, calendarSummary: [], calendarResults: [] }),
    runMaterialsFn: async () => ({ ok: true, newMaterialCount: 0, indexedCount: 0, driveUploadedCount: 0, materialsPageUrl: null, collected: [] })
  }));

  assert.equal(typeof result.laneTimings.total_ms, "number");
  assert.ok(result.laneTimings.total_ms >= 25);
  assert.equal(typeof result.laneTimings.playback.started_at, "string");
  assert.equal(typeof result.laneTimings.playback.ended_at, "string");
  assert.equal(typeof result.laneTimings.playback.elapsed_ms, "number");
  assert.equal(typeof result.laneTimings.worker.started_at, "string");
  assert.equal(typeof result.laneTimings.worker.ended_at, "string");
  assert.equal(typeof result.laneTimings.worker.elapsed_ms, "number");
});
