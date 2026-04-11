const path = require("path");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const { resolveSettingsPath } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));
const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const {
  SessionExpiredError,
  attachEndedListener,
  clickLectureButton,
  ensureAuthenticatedSession,
  findSubjectById,
  getLectureEntry,
  getPlayerFrame,
  isLectureCompleted,
  openSubjectLectureRoom,
  readEndedEventState,
  readLectureProgress,
  readLectureEntries,
  readMediaState,
  saveCookies,
  selectWeek,
  startPlayback,
  waitForPlaybackStart
} = require(path.join(__dirname, "play_lectures.js"));

const screenshotDir = resolveSettingsPath(settings.browser.screenshot_dir);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function logStep(message, details) {
  const prefix = `[find_incomplete_and_test ${new Date().toISOString()}]`;
  if (details === undefined) {
    console.log(`${prefix} ${message}`);
    return;
  }

  console.log(`${prefix} ${message}`, details);
}

async function takeScreenshot(page, subjectId, weekNo, lectureNo, label) {
  const filename = `${formatTimestamp()}_${subjectId}_w${String(weekNo).padStart(2, "0")}_lecture${lectureNo}_${label}.png`;
  const filePath = path.join(screenshotDir, filename);
  await page.screenshot({
    path: filePath,
    fullPage: false
  });
  return filePath;
}

function buildSubjectSearchOrder() {
  const first = findSubjectById("subj_01");
  const rest = settings.subjects.filter((subject) => subject.id !== "subj_01");
  return first ? [first, ...rest] : [...settings.subjects];
}

async function getOpenWeekNumbers(page) {
  const openWeekLinks = page.locator(selectors.lecture_list.week_open_link);
  const count = await openWeekLinks.count().catch(() => 0);
  const weekNumbers = [];

  for (let index = 0; index < count; index += 1) {
    const rawWeekNo = await openWeekLinks.nth(index).getAttribute("data-week-no").catch(() => "");
    const parsedWeekNo = Number(rawWeekNo);
    if (Number.isInteger(parsedWeekNo)) {
      weekNumbers.push(parsedWeekNo);
    }
  }

  return [...new Set(weekNumbers)].sort((left, right) => left - right);
}

async function findFirstIncompleteInWeek(page, subject, weekNo) {
  logStep("select_week", {
    subject_id: subject.id,
    subject_name: subject.name,
    week_no: weekNo
  });
  const selected = await selectWeek(page, weekNo);
  if (!selected) {
    logStep("week_not_available", {
      subject_id: subject.id,
      week_no: weekNo
    });
    return null;
  }

  const lectureEntries = await readLectureEntries(page);
  logStep("week_entries", {
    subject_id: subject.id,
    week_no: weekNo,
    lectures: lectureEntries.map((entry) => ({
      lecture_no: entry.lecture_no,
      title: entry.title,
      percent: entry.percent,
      status_text: entry.statusText
    }))
  });
  const lectureEntry = lectureEntries.find((entry) => !isLectureCompleted(entry));
  if (!lectureEntry) {
    logStep("week_all_completed", {
      subject_id: subject.id,
      week_no: weekNo
    });
    return null;
  }

  return {
    subject,
    weekNo,
    lectureNo: lectureEntry.lecture_no,
    lectureTitle: lectureEntry.title,
    lectureEntry
  };
}

async function findIncompleteLecture(session) {
  const subjects = buildSubjectSearchOrder();

  for (const subject of subjects) {
    logStep("open_subject_week2", {
      subject_id: subject.id,
      subject_name: subject.name
    });
    await openSubjectLectureRoom(session.page, subject);
    const week2Incomplete = await findFirstIncompleteInWeek(session.page, subject, 2);
    if (week2Incomplete) {
      logStep("found_incomplete_week2", week2Incomplete);
      return week2Incomplete;
    }
  }

  for (const subject of subjects) {
    logStep("open_subject_fallback", {
      subject_id: subject.id,
      subject_name: subject.name
    });
    await openSubjectLectureRoom(session.page, subject);
    const openWeekNumbers = await getOpenWeekNumbers(session.page);
    logStep("open_weeks", {
      subject_id: subject.id,
      week_numbers: openWeekNumbers
    });

    for (const weekNo of openWeekNumbers) {
      if (weekNo === 2) {
        continue;
      }

      const incomplete = await findFirstIncompleteInWeek(session.page, subject, weekNo);
      if (incomplete) {
        return incomplete;
      }
    }
  }

  return null;
}

async function pausePlayback(frame) {
  await frame.evaluate(({ videoSelector, audioSelector }) => {
    const media = document.querySelector(videoSelector) || (audioSelector ? document.querySelector(audioSelector) : null);
    if (media && typeof media.pause === "function") {
      media.pause();
    }
  }, {
    videoSelector: selectors.player.video_element,
    audioSelector: selectors.player.audio_element
  }).catch(() => {});
}

async function main() {
  let session;
  let startScreenshotPath;
  let stopScreenshotPath;
  let errorScreenshotPath;
  const startedAt = Date.now();
  const unexpectedEvents = [];

  try {
    logStep("ensure_authenticated_session_start");
    session = await ensureAuthenticatedSession({
      allowAutoLogin: false
    });
    logStep("ensure_authenticated_session_done", {
      current_url: session.page.url()
    });
  } catch (error) {
    if (error instanceof SessionExpiredError) {
      console.log("LOGIN_REQUIRED");
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  const onPopup = async (popup) => {
    unexpectedEvents.push({
      type: "popup",
      url: popup.url()
    });
  };

  const onDialog = async (dialog) => {
    unexpectedEvents.push({
      type: "dialog",
      message: dialog.message()
    });
    await dialog.dismiss().catch(() => {});
  };

  session.page.on("popup", onPopup);
  session.page.on("dialog", onDialog);

  try {
    logStep("find_incomplete_lecture_start");
    const target = await findIncompleteLecture(session);
    if (!target) {
      console.log(JSON.stringify({
        ok: false,
        error: "미수강 강의를 찾지 못했습니다. 현재 확인된 오픈 강의는 모두 수강 완료 상태입니다."
      }, null, 2));
      process.exitCode = 1;
      return;
    }

    logStep("target_selected", target);
    await openSubjectLectureRoom(session.page, target.subject);
    logStep("subject_room_opened", {
      current_url: session.page.url()
    });
    await selectWeek(session.page, target.weekNo);
    logStep("week_selected", {
      current_url: session.page.url(),
      week_no: target.weekNo
    });

    const lectureEntry = await getLectureEntry(session.page, target.lectureNo);
    logStep("lecture_entry_loaded", lectureEntry);
    await clickLectureButton(session.page, lectureEntry);
    logStep("lecture_clicked", {
      lecture_no: target.lectureNo,
      current_url: session.page.url()
    });

    const frame = await getPlayerFrame(session.page);
    logStep("player_frame_ready");
    await attachEndedListener(frame);
    await startPlayback(frame);
    logStep("playback_start_requested");

    const playbackStart = await waitForPlaybackStart(session.page, frame, {
      timeoutMs: 15000
    });
    logStep("playback_start_result", playbackStart);

    startScreenshotPath = await takeScreenshot(
      session.page,
      target.subject.id,
      target.weekNo,
      target.lectureNo,
      "start"
    );

    const measurementPoints = [];
    const playbackStartedAt = Date.now();
    let endedEarly = false;
    let lastProgress = await readLectureProgress(session.page, lectureEntry);
    let lastMediaState = await readMediaState(frame);

    for (let index = 1; index <= 3; index += 1) {
      await delay(5000);
      lastProgress = await readLectureProgress(session.page, lectureEntry);
      lastMediaState = await readMediaState(frame);
      measurementPoints.push({
        sample: index,
        elapsed_ms: Date.now() - playbackStartedAt,
        progress_percent: lastProgress.percent,
        status_text: lastProgress.statusText,
        time_text: lastMediaState.timeText,
        current_time_seconds: lastMediaState.currentTime,
        paused: lastMediaState.paused
      });
      logStep("progress_sample", measurementPoints[measurementPoints.length - 1]);
    }

    while (Date.now() - playbackStartedAt < 5 * 60 * 1000) {
      await delay(5000);
      lastProgress = await readLectureProgress(session.page, lectureEntry);
      lastMediaState = await readMediaState(frame);
      logStep("playback_watchdog", {
        elapsed_ms: Date.now() - playbackStartedAt,
        progress_percent: lastProgress.percent,
        time_text: lastMediaState.timeText,
        current_time_seconds: lastMediaState.currentTime,
        paused: lastMediaState.paused
      });

      if (await readEndedEventState(frame)) {
        endedEarly = true;
        logStep("ended_event_observed");
        break;
      }
    }

    await pausePlayback(frame);
    stopScreenshotPath = await takeScreenshot(
      session.page,
      target.subject.id,
      target.weekNo,
      target.lectureNo,
      endedEarly ? "ended" : "stopped"
    );

    await saveCookies(session.context);

    console.log(JSON.stringify({
      ok: true,
      found_target: {
        subject_id: target.subject.id,
        subject_name: target.subject.name,
        week_no: target.weekNo,
        lecture_no: target.lectureNo,
        lecture_title: target.lectureTitle
      },
      playback_started: playbackStart.started,
      ended_listener_registered: true,
      progress_measurements: measurementPoints,
      final_progress_percent: lastProgress.percent,
      final_status_text: lastProgress.statusText,
      final_time_text: lastMediaState.timeText,
      final_current_time_seconds: lastMediaState.currentTime,
      ended_event_observed: endedEarly,
      elapsed_ms: Date.now() - startedAt,
      final_url: session.page.url(),
      start_screenshot: startScreenshotPath,
      stop_screenshot: stopScreenshotPath,
      unexpected_events: unexpectedEvents
    }, null, 2));
  } catch (error) {
    if (session?.page) {
      errorScreenshotPath = await takeScreenshot(session.page, "unknown", "00", "0", "error").catch(() => null);
    }

    console.error(JSON.stringify({
      ok: false,
      elapsed_ms: Date.now() - startedAt,
      final_url: session?.page?.url() || null,
      error: error.message,
      error_screenshot: errorScreenshotPath,
      unexpected_events: unexpectedEvents
    }, null, 2));
    process.exitCode = 1;
  } finally {
    session?.page?.removeListener("popup", onPopup);
    session?.page?.removeListener("dialog", onDialog);
    await session?.context?.close().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({
      ok: false,
      error: error.message
    }, null, 2));
    process.exitCode = 1;
  });
}
