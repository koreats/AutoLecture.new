class LaneScheduler {
  async run(params) {
    const startedAt = Date.now();
    const {
      runWhisperFn,
      runNotesFn
    } = params;
    const laneParams = {
      ...params,
      runWhisperFn,
      runNotesFn
    };

    const [playbackSettled, workerSettled] = await Promise.allSettled([
      this._runPlaybackLane(laneParams),
      this._runWorkerLane(laneParams)
    ]);

    const endedAt = Date.now();

    const playbackResult = playbackSettled.status === "fulfilled"
      ? playbackSettled.value
      : this._buildPlaybackFailure(laneParams, playbackSettled.reason, null);

    const workerResults = workerSettled.status === "fulfilled"
      ? workerSettled.value
      : this._buildWorkerLaneFailure(laneParams, workerSettled.reason);

    return {
      playbackResult,
      workerResults,
      laneTimings: {
        total_ms: endedAt - startedAt,
        playback: playbackResult.timing || null,
        worker: workerResults.timing || null
      }
    };
  }

  async _runPlaybackLane(params) {
    const startedAt = Date.now();
    const {
      weekNo,
      dryRun,
      sendTelegram,
      allowAutoLogin,
      runPlaybackFn,
      logStageFn,
      updateStateFn,
      updateLaneFn,
      expectedLectureCount
    } = params;

    await logStageFn("playback", "entered", { weekNo, lane: "playback" });
    await updateStateFn({ current_stage: "playback" }, dryRun);
    await updateLaneFn?.("playback", {
      status: "running",
      started_at: new Date(startedAt).toISOString(),
      ended_at: null
    });

    try {
      const result = dryRun
        ? this._dryRunPlaybackResult(weekNo, expectedLectureCount)
        : await runPlaybackFn({
            weekNo,
            sendTelegram: sendTelegram !== false,
            allowAutoLogin,
            profileKey: "playback",
            owner: "playback"
          });

      const endedAt = Date.now();
      const payload = {
        ...result,
        lane: "playback"
      };
      await logStageFn("playback", "completed", payload);
      await updateLaneFn?.("playback", {
        status: result.ok !== false ? "completed" : "failed",
        ended_at: new Date(endedAt).toISOString(),
        error: result.ok !== false ? null : (result.error || "Playback lane failed")
      });

      return {
        ...result,
        timing: {
          started_at: new Date(startedAt).toISOString(),
          ended_at: new Date(endedAt).toISOString(),
          elapsed_ms: endedAt - startedAt
        }
      };
    } catch (error) {
      const failure = this._buildPlaybackFailure(params, error, startedAt);
      await updateLaneFn?.("playback", {
        status: "failed",
        ended_at: new Date().toISOString(),
        error: failure.error
      });
      await logStageFn("playback", "failed", {
        weekNo,
        lane: "playback",
        error: failure.error
      });
      return failure;
    }
  }

  async _runWorkerLane(params) {
    const startedAt = Date.now();
    const {
      weekNo,
      dryRun,
      allowAutoLogin,
      logStageFn,
      updateLaneFn,
      runDownloadFn,
      runWhisperFn,
      runNotesFn,
      runNoticesFn,
      runMaterialsFn,
      expectedLectureCount
    } = params;

    const results = {
      download: null,
      whisper: null,
      notes: null,
      notices: null,
      materials: null,
      timing: null
    };
    const workerQueue = ["download", "whisper", "notes", "notices", "materials"];

    await updateLaneFn?.("worker", {
      status: "running",
      current_task: null,
      queue_remaining: [...workerQueue],
      started_at: new Date(startedAt).toISOString(),
      ended_at: null
    });

    const workerTasks = [
      {
        key: "download",
        run: async () => {
          await logStageFn("download", "entered", { weekNo, lane: "worker" });
          if (dryRun) {
            return {
              ok: true,
              success_count: expectedLectureCount || 0,
              failure_count: 0,
              results: [],
              failures: []
            };
          }

          return runDownloadFn({
            weekNo,
            profileKey: "worker",
            owner: "worker"
          });
        },
        fallback: (error) => ({
          success_count: 0,
          failure_count: expectedLectureCount || 0,
          results: [],
          failures: [{ error: error.message }]
        })
      },
      {
        key: "whisper",
        run: async () => {
          await logStageFn("whisper", "entered", { weekNo, lane: "worker" });

          if (results.download?.ok === false) {
            throw new Error("Download failed; skipping Whisper stage");
          }

          if (dryRun) {
            return {
              ok: true,
              file_count: expectedLectureCount || 0,
              saved_count: expectedLectureCount || 0
            };
          }

          return runWhisperFn({ weekNo });
        },
        fallback: () => ({
          file_count: 0,
          saved_count: 0,
          summary_path: null
        })
      },
      {
        key: "notes",
        run: async () => {
          await logStageFn("notes", "entered", { weekNo, lane: "worker" });

          if (results.whisper?.ok === false) {
            throw new Error("Whisper stage failed; skipping note generation");
          }

          if (dryRun) {
            return {
              ok: true,
              successCount: expectedLectureCount || 0,
              failureCount: 0,
              failures: [],
              notesUrl: null,
              uploadResults: [],
              bySubject: []
            };
          }

          return runNotesFn({ weekNo, dryRun });
        },
        fallback: (error) => ({
          successCount: 0,
          failureCount: expectedLectureCount || 0,
          failures: [{ error: error.message }],
          notesUrl: null,
          uploadResults: [],
          bySubject: []
        })
      },
      {
        key: "notices",
        run: async () => {
          await logStageFn("notices", "entered", { weekNo, lane: "worker" });
          return runNoticesFn({
            weekNo,
            dryRun,
            sendTelegram: !dryRun,
            allowAutoLogin,
            profileKey: "worker",
            owner: "worker"
          });
        },
        fallback: () => ({
          newNoticeCount: 0,
          importantCount: 0,
          noticesPageUrl: null,
          calendarSummary: [],
          calendarResults: []
        })
      },
      {
        key: "materials",
        run: async () => {
          await logStageFn("materials", "entered", { weekNo, lane: "worker" });
          return runMaterialsFn({
            weekNo,
            dryRun,
            sendTelegram: false,
            mode: dryRun ? "dry-run" : "weekly",
            allowAutoLogin,
            profileKey: "worker",
            owner: "worker"
          });
        },
        fallback: () => ({
          newMaterialCount: 0,
          indexedCount: 0,
          driveUploadedCount: 0,
          materialsPageUrl: null,
          collected: []
        })
      }
    ];

    for (const task of workerTasks) {
      const taskIndex = workerTasks.findIndex((entry) => entry.key === task.key);
      const remainingAtStart = workerTasks.slice(taskIndex).map((entry) => entry.key);
      await updateLaneFn?.("worker", {
        current_task: task.key,
        queue_remaining: remainingAtStart
      });

      try {
        const result = await task.run();
        results[task.key] = result && result.ok !== undefined
          ? result
          : { ok: true, ...result };
        const remainingAfter = workerTasks.slice(taskIndex + 1).map((entry) => entry.key);
        await updateLaneFn?.("worker", {
          current_task: null,
          queue_remaining: remainingAfter,
          error: null
        });
        await logStageFn(task.key, "completed", { lane: "worker", ok: true });
      } catch (error) {
        results[task.key] = {
          ok: false,
          error: error.message,
          ...task.fallback(error)
        };
        const remainingAfter = workerTasks.slice(taskIndex + 1).map((entry) => entry.key);
        await updateLaneFn?.("worker", {
          current_task: null,
          queue_remaining: remainingAfter,
          error: error.message
        });
        await logStageFn(task.key, "failed", { lane: "worker", error: error.message });
      }
    }

    const endedAt = Date.now();
    const hasAnyFailure = workerTasks.some((task) => results[task.key]?.ok === false);
    results.timing = {
      started_at: new Date(startedAt).toISOString(),
      ended_at: new Date(endedAt).toISOString(),
      elapsed_ms: endedAt - startedAt
    };
    await updateLaneFn?.("worker", {
      status: hasAnyFailure ? "partial" : "completed",
      current_task: null,
      queue_remaining: [],
      ended_at: new Date(endedAt).toISOString(),
      error: hasAnyFailure ? "One or more worker tasks failed" : null
    });

    return results;
  }

  _dryRunPlaybackResult(weekNo, expectedLectureCount) {
    return {
      ok: true,
      weekNo,
      totalPlayedCount: expectedLectureCount || 0,
      totalSkippedCount: 0,
      totalFailedCount: 0,
      failures: [],
      missingLectures: [],
      elapsedMs: 0,
      runLogPath: null
    };
  }

  _buildPlaybackFailure(params, error, startedAt) {
    const endedAt = Date.now();
    return {
      ok: false,
      weekNo: Number(params.weekNo),
      totalPlayedCount: 0,
      totalSkippedCount: 0,
      totalFailedCount: 0,
      failures: [],
      missingLectures: [],
      elapsedMs: startedAt ? endedAt - startedAt : 0,
      runLogPath: null,
      error: error?.message || "Playback lane failed",
      timing: startedAt ? {
        started_at: new Date(startedAt).toISOString(),
        ended_at: new Date(endedAt).toISOString(),
        elapsed_ms: endedAt - startedAt
      } : null
    };
  }

  _buildWorkerLaneFailure(params, error) {
    const message = error?.message || "Worker lane failed";
    return {
      download: {
        ok: false,
        error: message,
        success_count: 0,
        failure_count: params.expectedLectureCount || 0,
        results: [],
        failures: [{ error: message }]
      },
      whisper: {
        ok: false,
        error: message,
        file_count: 0,
        saved_count: 0,
        summary_path: null
      },
      notes: {
        ok: false,
        error: message,
        successCount: 0,
        failureCount: params.expectedLectureCount || 0,
        failures: [{ error: message }],
        notesUrl: null,
        uploadResults: [],
        bySubject: []
      },
      notices: {
        ok: false,
        error: message,
        newNoticeCount: 0,
        importantCount: 0,
        noticesPageUrl: null,
        calendarSummary: [],
        calendarResults: []
      },
      materials: {
        ok: false,
        error: message,
        newMaterialCount: 0,
        indexedCount: 0,
        driveUploadedCount: 0,
        materialsPageUrl: null,
        collected: []
      },
      timing: null
    };
  }
}

module.exports = new LaneScheduler();
