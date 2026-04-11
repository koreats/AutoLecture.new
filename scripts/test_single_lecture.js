const path = require("path");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const { resolveSettingsPath } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));
const {
  SessionExpiredError,
  clickLectureButton,
  ensureAuthenticatedSession,
  findSubjectById,
  getLectureEntry,
  getPlayerFrame,
  monitorLectureCompletion,
  openSubjectLectureRoom,
  saveCookies,
  startPlayback,
  waitForPlaybackStart
} = require(path.join(__dirname, "play_lectures.js"));

const screenshotDir = resolveSettingsPath(settings.browser.screenshot_dir);

function parseArgs(argv) {
  const args = {};

  for (const rawArg of argv) {
    if (!rawArg.startsWith("--")) {
      continue;
    }

    const [key, value = "true"] = rawArg.slice(2).split("=");
    args[key] = value;
  }

  return args;
}

function formatTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

async function takeScreenshot(page, subjectId, lectureNo, label) {
  const filename = `${formatTimestamp()}_${subjectId}_lecture${lectureNo}_${label}.png`;
  const filePath = path.join(screenshotDir, filename);
  await page.screenshot({
    path: filePath,
    fullPage: false
  });
  return filePath;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const subjectId = args["test-subject"] || "subj_01";
  const lectureNo = Number(args["test-lecture"] || "1");
  const maxWatchMinutes = Number(args["max-watch-minutes"] || "5");
  const loginConfirmationMode = args["login-confirmation-mode"] || "stdin";
  const maxWatchMs = maxWatchMinutes * 60 * 1000;
  const subject = findSubjectById(subjectId);

  if (!subject) {
    throw new Error(`Unknown subject id: ${subjectId}`);
  }

  if (!Number.isInteger(lectureNo) || lectureNo < 1) {
    throw new Error(`Invalid lecture number: ${lectureNo}`);
  }

  let session;
  let startScreenshotPath;
  let endScreenshotPath;
  let errorScreenshotPath;
  const unexpectedEvents = [];
  const startedAt = Date.now();

  try {
    session = await ensureAuthenticatedSession({
      allowAutoLogin: false,
      loginConfirmationMode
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
    await openSubjectLectureRoom(session.page, subject);

    if (session.page.url().includes("error500")) {
      throw new Error(`Unexpected LMS error page: ${session.page.url()}`);
    }

    const lectureEntry = await getLectureEntry(session.page, lectureNo);
    await clickLectureButton(session.page, lectureEntry);

    if (session.page.url().includes("error500")) {
      throw new Error(`Unexpected LMS error page after lecture click: ${session.page.url()}`);
    }

    const frame = await getPlayerFrame(session.page);
    await startPlayback(frame);
    const playbackStart = await waitForPlaybackStart(session.page, frame, {
      timeoutMs: 15000
    });

    startScreenshotPath = await takeScreenshot(session.page, subject.id, lectureNo, "start");

    const completionResult = await monitorLectureCompletion(session.page, lectureEntry, {
      maxWatchMs
    });

    endScreenshotPath = await takeScreenshot(
      session.page,
      subject.id,
      lectureNo,
      completionResult.strategy === "watch-timeout" ? "partial" : "complete"
    );

    await saveCookies(session.context);

    console.log(JSON.stringify({
      ok: true,
      subject_id: subject.id,
      subject_name: subject.name,
      lecture_no: lectureNo,
      lecture_title: lectureEntry.title,
      playback_started: playbackStart.started,
      completion_strategy: completionResult.strategy,
      timed_out: completionResult.strategy === "watch-timeout",
      elapsed_ms: Date.now() - startedAt,
      final_url: session.page.url(),
      progress_percent: completionResult.progressState?.percent ?? null,
      start_screenshot: startScreenshotPath,
      end_screenshot: endScreenshotPath,
      unexpected_events: unexpectedEvents
    }, null, 2));
  } catch (error) {
    if (session?.page) {
      errorScreenshotPath = await takeScreenshot(session.page, subject.id, lectureNo, "error").catch(() => null);
    }

    console.error(JSON.stringify({
      ok: false,
      subject_id: subject.id,
      subject_name: subject.name,
      lecture_no: lectureNo,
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
