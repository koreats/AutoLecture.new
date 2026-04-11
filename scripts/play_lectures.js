const fs = require("fs/promises");
const path = require("path");
const { chromium } = require("playwright");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const state = require(path.join(__dirname, "..", "modules", "state_manager.js"));
const telegram = require(path.join(__dirname, "..", "modules", "telegram_handler.js"));
const {
  readCookiesFile: readStoredCookiesFile,
  filterValidCookies,
  hasValidSession
} = require(path.join(__dirname, "..", "modules", "cookie_utils.js"));
const authCoordinator = require(path.join(__dirname, "..", "modules", "auth_coordinator.js"));
const profileLockManager = require(path.join(__dirname, "..", "modules", "profile_lock.js"));
const login = require(path.join(__dirname, "login.js"));
const { captureNavigationFailure } = require(path.join(__dirname, "..", "modules", "navigation_diagnostics.js"));
const { resolveDataFile, resolveSettingsPath } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const cookiesPath = resolveDataFile("cookies.json");
const logDir = resolveSettingsPath(settings.logging.log_dir);
const screenshotDir = resolveSettingsPath(settings.browser.screenshot_dir);
const lmsDashboardUrl = settings.site.lms_lecture_url;
const lmsSubjectRoomPath = settings.site.lms_subject_room_path || "/atnlcSubj/lectRoom";
const runLogStamp = new Date().toISOString().replace(/[:.]/g, "-");
const runLogPath = path.join(logDir, `play_lectures_${runLogStamp}.jsonl`);
const runtimeContext = {
  weekNo: null,
  sendTelegram: true
};

class SessionExpiredError extends Error {
  constructor(message = "Session expired") {
    super(message);
    this.name = "SessionExpiredError";
  }
}

class PlaybackStalledError extends Error {
  constructor(message = "Playback stalled") {
    super(message);
    this.name = "PlaybackStalledError";
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

async function randomDelay(min = 500, max = 2000) {
  await delay(randomBetween(min, max));
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function formatDuration(durationMs) {
  const totalSeconds = Math.max(0, Math.round(Number(durationMs || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}시간 ${minutes}분`;
  }

  return `${minutes}분 ${seconds}초`;
}

function getActiveWeekNo() {
  const weekNo = Number(runtimeContext.weekNo);
  return Number.isFinite(weekNo) && weekNo > 0 ? weekNo : 0;
}

function parseTimeToSeconds(value) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return null;
  }

  const match = normalized.match(/(\d{1,2}:)?\d{1,2}:\d{2}/);
  if (!match) {
    return null;
  }

  const parts = match[0].split(":").map((part) => Number(part));
  if (parts.some((part) => Number.isNaN(part))) {
    return null;
  }

  if (parts.length === 2) {
    return (parts[0] * 60) + parts[1];
  }

  return (parts[0] * 3600) + (parts[1] * 60) + parts[2];
}

function parsePercent(...candidates) {
  const parsedValues = [];

  for (const candidate of candidates) {
    const normalized = normalizeText(candidate);
    if (!normalized) {
      continue;
    }

    const percentMatch = normalized.match(/(\d+(?:\.\d+)?)%/);
    if (percentMatch) {
      parsedValues.push(Number(percentMatch[1]));
      continue;
    }

    const numberMatch = normalized.match(/\d+(?:\.\d+)?/);
    if (numberMatch) {
      parsedValues.push(Number(numberMatch[0]));
    }
  }

  if (!parsedValues.length) {
    return null;
  }

  return Math.max(...parsedValues);
}

async function findFirstVisible(locator) {
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      return candidate;
    }
  }

  return null;
}

async function hasVisible(locator) {
  return Boolean(await findFirstVisible(locator));
}

function isLectureCompleted(entry) {
  return /학습완료/.test(entry.statusText || "") || (typeof entry.percent === "number" && entry.percent >= 95);
}

async function ensureParentDir(filePath) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

function formatTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

async function appendRunLog(entry) {
  await ensureParentDir(runLogPath);
  await fs.appendFile(runLogPath, `${JSON.stringify(entry)}\n`, "utf8");
}

async function logRunEvent(event, payload = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    event,
    ...payload
  };

  console.log(JSON.stringify(entry));
  await appendRunLog(entry);
  return entry;
}

async function takeErrorScreenshot(page, subject, lectureNo, label) {
  if (!page) {
    return null;
  }

  const subjectPart = subject?.id || "unknown";
  const lecturePart = lectureNo ? `lecture${lectureNo}` : "lecture0";
  const filename = `${formatTimestamp()}_${subjectPart}_${lecturePart}_${label}.png`;
  const filePath = path.join(screenshotDir, filename);
  await ensureParentDir(filePath);
  await page.screenshot({
    path: filePath,
    fullPage: false
  }).catch(() => {});
  return filePath;
}

async function sendTelegramMessage(text, options = {}) {
  if (runtimeContext.sendTelegram === false && options.force !== true) {
    await logRunEvent("telegram_skipped", { text });
    return null;
  }

  const response = await telegram.send(text, {
    dryRun: options.dryRun === true
  });
  await logRunEvent("telegram_sent", {
    text
  });
  return response;
}

async function readCookiesFile() {
  const cookies = await readStoredCookiesFile(cookiesPath);
  return filterValidCookies(cookies);
}

async function applyCookies(context) {
  const cookies = await readCookiesFile();
  if (cookies.length) {
    await context.addCookies(cookies).catch(() => {});
  }
}

async function saveCookies(context) {
  const cookies = await context.cookies();
  await ensureParentDir(cookiesPath);
  await fs.writeFile(cookiesPath, `${JSON.stringify(cookies, null, 2)}\n`, "utf8");
}

function buildLecturePlan() {
  return settings.subjects.map((subject) => ({
    subject_id: subject.id,
    subject_name: subject.name,
    week: getActiveWeekNo(),
    lectures: Array.from({ length: settings.course.lectures_per_week }, (_, index) => index + 1)
  }));
}

function findSubjectById(subjectId) {
  return settings.subjects.find((subject) => subject.id === subjectId) || null;
}

function getBrowserProfileDir(profileKey = "playback") {
  const configKey = `profile_dir_${profileKey}`;
  const configuredProfileDir = settings.browser[configKey] || settings.browser.profile_dir;
  return resolveSettingsPath(configuredProfileDir);
}

async function clearBrowserSingletonFiles(profileDir) {
  for (const fileName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    await fs.unlink(path.join(profileDir, fileName)).catch(() => {});
  }
}

async function launchContext(options = {}) {
  const profileKey = options.profileKey || "playback";
  const profileDir = getBrowserProfileDir(profileKey);
  const profileHandle = await profileLockManager.acquire(profileKey);
  try {
    await clearBrowserSingletonFiles(profileDir);
    const context = await chromium.launchPersistentContext(profileDir, {
      headless: settings.browser.headless,
      acceptDownloads: options.acceptDownloads === true,
      viewport: {
        width: settings.browser.viewport_width,
        height: settings.browser.viewport_height
      }
    });

    const originalClose = context.close.bind(context);
    context.close = async () => {
      try {
        await originalClose();
      } finally {
        await profileLockManager.release(profileKey, profileHandle);
      }
    };

    await applyCookies(context);
    return context;
  } catch (error) {
    await profileLockManager.release(profileKey, profileHandle);
    throw error;
  }
}

async function getPrimaryPage(context) {
  return context.pages()[0] || context.newPage();
}

async function gotoWithRecovery(page, url) {
  try {
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
  } catch (error) {
    if (!String(error.message).includes("net::ERR_ABORTED")) {
      throw error;
    }
    await page.waitForLoadState("domcontentloaded", {
      timeout: 60000
    }).catch(() => {});
  }
}

async function waitForPageReady(page, selector) {
  if (selector) {
    await page.locator(selector).first().waitFor({
      state: "visible",
      timeout: 60000
    });
    return;
  }

  await page.waitForLoadState("networkidle", {
    timeout: 10000
  }).catch(() => {});
}

async function gotoAndWait(page, url, selector) {
  await gotoWithRecovery(page, url);
  await waitForPageReady(page, selector);
  await randomDelay();
}

async function isLoginPage(page) {
  const url = page.url();
  if (url.includes("/html/main/ssoko.html")) {
    return true;
  }

  if (!selectors.login?.student_id_input) {
    return false;
  }

  return (await page.locator(selectors.login.student_id_input).count().catch(() => 0)) > 0;
}

async function ensureSessionAlive(page) {
  if (await isLoginPage(page)) {
    throw new SessionExpiredError();
  }
}

async function goToDashboard(page) {
  await gotoWithRecovery(page, lmsDashboardUrl);
  if (await isLoginPage(page)) {
    return false;
  }
  await waitForPageReady(page, selectors.lms.subject_list);
  await randomDelay();
  return (await page.locator(selectors.lms.subject_list).count().catch(() => 0)) > 0;
}

async function ensureAuthenticatedSession(options = {}) {
  const allowAutoLogin = options.allowAutoLogin !== false;
  const loginConfirmationMode = options.loginConfirmationMode;
  const acceptDownloads = options.acceptDownloads === true;
  const profileKey = options.profileKey || "playback";
  const owner = options.owner || profileKey;
  const profileDir = getBrowserProfileDir(profileKey);
  const storedCookies = await readCookiesFile();
  let context = await launchContext({ acceptDownloads, profileKey });
  let page = await getPrimaryPage(context);

  if (await goToDashboard(page).catch(() => false)) {
    return { context, page, profileKey };
  }

  await context.close().catch(() => {});

  if (owner === "worker") {
    console.log("[worker] Session expired, waiting for playback lane to refresh auth...");
    const waitResult = await authCoordinator.waitForAuth(120000);
    console.log(`[worker] Auth refresh ${waitResult.waited ? "waited and completed" : "already done"}: ${waitResult.refreshedAt}`);

    context = await launchContext({ acceptDownloads, profileKey });
    page = await getPrimaryPage(context);

    if (await goToDashboard(page).catch(() => false)) {
      return { context, page, profileKey };
    }

    await context.close().catch(() => {});
    throw new SessionExpiredError("Worker: session still invalid after auth refresh wait");
  }

  if (!allowAutoLogin) {
    const sessionState = hasValidSession(storedCookies)
      ? "session cookie exists but LMS rejected it"
      : "no valid session cookie found";
    throw new SessionExpiredError(`Stored cookies are not valid; login is required (${sessionState})`);
  }

  authCoordinator.startRefresh();
  const previousConfirmationMode = process.env.LOGIN_CONFIRMATION_MODE;
  try {
    if (loginConfirmationMode) {
      process.env.LOGIN_CONFIRMATION_MODE = loginConfirmationMode;
    }

    await login.main({
      profileKey,
      profileDir,
      cookiesPath,
      owner
    });
    authCoordinator.completeRefresh();
  } catch (loginError) {
    authCoordinator.failRefresh(loginError);
    throw loginError;
  } finally {
    if (loginConfirmationMode) {
      if (previousConfirmationMode === undefined) {
        delete process.env.LOGIN_CONFIRMATION_MODE;
      } else {
        process.env.LOGIN_CONFIRMATION_MODE = previousConfirmationMode;
      }
    }
  }

  context = await launchContext({ acceptDownloads, profileKey });
  page = await getPrimaryPage(context);

  if (!(await goToDashboard(page).catch(() => false))) {
    await context.close().catch(() => {});
    throw new Error("Login session is not valid after login.js completed");
  }

  return { context, page, profileKey };
}

async function refreshAuthenticatedSession(session) {
  if (session?.context) {
    await session.context.close().catch(() => {});
  }
  return ensureAuthenticatedSession({
    profileKey: session?.profileKey || "playback"
  });
}

async function openSubjectLectureRoom(page, subject) {
  const dashboardReady = await goToDashboard(page);
  if (!dashboardReady) {
    throw new SessionExpiredError();
  }

  const subjectCard = page.locator(selectors.lms.subject_list).filter({
    hasText: subject.name
  }).first();

  await subjectCard.waitFor({
    state: "visible",
    timeout: 60000
  });

  const enterButton = subjectCard.locator(selectors.lms.subject_link_button).first();
  const previousUrl = page.url();

  await randomDelay();
  await Promise.allSettled([
    page.waitForLoadState("domcontentloaded", {
      timeout: 60000
    }),
    enterButton.click()
  ]);

  await page.waitForURL((url) => {
    const href = url.toString();
    return href.includes(lmsSubjectRoomPath) || href !== previousUrl;
  }, {
    timeout: 30000
  }).catch(() => {});

  await ensureSessionAlive(page);

  const currentWeekLocator = page.locator(selectors.lecture_list.week_row);
  const weekVisible = await hasVisible(currentWeekLocator);
  if (!weekVisible && selectors.lecture_list.lecture_room_menu) {
    const lectureRoomMenu = page.locator(selectors.lecture_list.lecture_room_menu).first();
    const lectureRoomMenuVisible = await lectureRoomMenu.isVisible().catch(() => false);

    if (lectureRoomMenuVisible) {
      await randomDelay();
      await Promise.allSettled([
        page.waitForLoadState("domcontentloaded", {
          timeout: 60000
        }),
        lectureRoomMenu.click()
      ]);
    }
  }

  await waitForPageReady(page, selectors.lecture_list.week_row);
  await ensureSessionAlive(page);

  const visibleWeekLocator = await findFirstVisible(currentWeekLocator);
  if (!visibleWeekLocator) {
    throw new Error("Lecture week navigation did not become visible");
  }

  await randomDelay();
}

async function selectWeek(page, weekNo) {
  const variants = Array.from(new Set([
    String(Number(weekNo)),
    String(weekNo).padStart(2, "0")
  ].filter((value) => value && value !== "NaN")));

  const selectedInput = page.locator("#weekNo").first();
  const selectedValue = await selectedInput.inputValue().catch(() => "");
  if (variants.includes(selectedValue)) {
    const lectureCount = await page.locator(selectors.lecture_list.lecture_item).count().catch(() => 0);
    if (lectureCount > 0) {
      return true;
    }
  }

  for (const variant of variants) {
    const visibleSelectedRow = await findFirstVisible(
      page.locator(selectors.lecture_list.week_row).filter({
        has: page.locator(`${selectors.lecture_list.week_link}[data-week-no="${variant}"]`)
      })
    );

    if (visibleSelectedRow) {
      return true;
    }
  }

  let clickableWeekLink = null;
  for (const variant of variants) {
    clickableWeekLink = await findFirstVisible(
      page.locator(`${selectors.lecture_list.week_link}[data-week-no="${variant}"]`)
    );
    if (clickableWeekLink) {
      break;
    }
  }

  if (!clickableWeekLink) {
    return false;
  }

  await randomDelay();
  await Promise.allSettled([
    page.waitForLoadState("domcontentloaded", {
      timeout: 30000
    }),
    clickableWeekLink.click()
  ]);

  const selected = await page.waitForFunction((expectedVariants) => {
    const selectedInputElement = document.querySelector("#weekNo");
    const selectedWeek = selectedInputElement ? String(selectedInputElement.value || "").trim() : "";
    return expectedVariants.includes(selectedWeek);
  }, variants, {
    timeout: 30000
  }).then(() => true).catch(() => false);

  if (!selected) {
    for (const variant of variants) {
      const visibleSelectedRow = await findFirstVisible(
        page.locator(selectors.lecture_list.week_row).filter({
          has: page.locator(`${selectors.lecture_list.week_link}[data-week-no="${variant}"]`)
        })
      );

      if (visibleSelectedRow) {
        await randomDelay();
        return true;
      }
    }
  }

  await randomDelay();
  return selected;
}

async function waitForWeekLectureList(page, weekNo) {
  const plannedCount = settings.course.lectures_per_week;
  const variants = Array.from(new Set([
    String(Number(weekNo)),
    String(weekNo).padStart(2, "0")
  ].filter((value) => value && value !== "NaN")));

  await page.waitForFunction(({ expectedVariants, lectureItemSelector, plannedLectureCount }) => {
    const selectedInput = document.querySelector("#weekNo");
    const selectedWeek = selectedInput ? String(selectedInput.value || "").trim() : "";
    const lectureCount = document.querySelectorAll(lectureItemSelector).length;
    return expectedVariants.includes(selectedWeek) && lectureCount >= plannedLectureCount;
  }, {
    expectedVariants: variants,
    lectureItemSelector: selectors.lecture_list.lecture_item,
    plannedLectureCount: plannedCount
  }, {
    timeout: 30000
  });

  await waitForPageReady(page, selectors.lecture_list.lecture_item);
  await randomDelay();
}

async function readLectureEntries(page) {
  const lectureItemCount = await page.locator(selectors.lecture_list.lecture_item).count().catch(() => 0);
  const plannedCount = settings.course.lectures_per_week;
  const lectureCount = Math.min(plannedCount, lectureItemCount);

  if (lectureCount < plannedCount) {
    throw new Error(`Expected ${plannedCount} lectures but found ${lectureCount}`);
  }

  const entries = [];

  for (let index = 0; index < lectureCount; index += 1) {
    const statusLocator = page.locator(selectors.lecture_list.status_badge).nth(index);
    const progressFillLocator = page.locator(selectors.lecture_list.progress_fill).nth(index);
    const statusText = normalizeText(await statusLocator.textContent().catch(() => ""));
    const dataPer = await statusLocator.getAttribute("data-per").catch(() => "");
    const fillStyle = await progressFillLocator.getAttribute("style").catch(() => "");

    entries.push({
      index,
      lecture_no: index + 1,
      title: normalizeText(await page.locator(selectors.lecture_list.lecture_title).nth(index).textContent().catch(() => "")),
      statusText,
      percent: parsePercent(dataPer, fillStyle, statusText),
      startTime: normalizeText(await page.locator(selectors.lecture_list.start_time).nth(index).textContent().catch(() => "")),
      endTime: normalizeText(await page.locator(selectors.lecture_list.end_time).nth(index).textContent().catch(() => ""))
    });
  }

  return entries;
}

async function getLectureEntry(page, lectureNo) {
  const entries = await readLectureEntries(page);
  const lecture = entries.find((entry) => entry.lecture_no === lectureNo);

  if (!lecture) {
    throw new Error(`Lecture ${lectureNo} was not found`);
  }

  return lecture;
}

async function clickLectureButton(page, lectureEntry) {
  const iframeLocator = page.locator(selectors.player.player_container).first();
  const previousSrc = await iframeLocator.getAttribute("src").catch(() => null);
  const lectureButton = page.locator(selectors.lecture_list.lecture_link).nth(lectureEntry.index);

  await lectureButton.waitFor({
    state: "visible",
    timeout: 60000
  });

  await randomDelay();
  await Promise.allSettled([
    page.waitForLoadState("domcontentloaded", {
      timeout: 30000
    }),
    lectureButton.click()
  ]);

  await iframeLocator.waitFor({
    state: "visible",
    timeout: 60000
  });

  if (previousSrc) {
    await page.waitForFunction(
      ({ selector, oldSrc }) => {
        const iframe = document.querySelector(selector);
        return Boolean(iframe && iframe.getAttribute("src") && iframe.getAttribute("src") !== oldSrc);
      },
      {
        timeout: 30000
      },
      {
        selector: selectors.player.player_container,
        oldSrc: previousSrc
      }
    ).catch(() => {});
  }

  await randomDelay();
}

async function getPlayerFrame(page) {
  const iframeLocator = page.locator(selectors.player.player_container).first();
  await iframeLocator.waitFor({
    state: "visible",
    timeout: 60000
  });

  const iframeHandle = await iframeLocator.elementHandle();
  const frame = iframeHandle ? await iframeHandle.contentFrame() : null;

  if (!frame) {
    throw new Error("Player iframe frame was not available");
  }

  return frame;
}

async function attachEndedListener(frame) {
  const attached = await frame.evaluate(({ videoSelector, audioSelector }) => {
    const media = document.querySelector(videoSelector) || (audioSelector ? document.querySelector(audioSelector) : null);
    if (!media) {
      window.__autolectureEnded = false;
      return false;
    }

    window.__autolectureEnded = Boolean(media.ended);

    if (!media.__autolectureEndedHooked) {
      media.addEventListener("ended", () => {
        window.__autolectureEnded = true;
      }, { once: true });
      media.__autolectureEndedHooked = true;
    }

    return true;
  }, {
    videoSelector: selectors.player.video_element,
    audioSelector: selectors.player.audio_element
  });

  if (!attached) {
    throw new Error("Playable media element was not found in player frame");
  }
}

async function readEndedEventState(frame) {
  return frame.evaluate(() => Boolean(window.__autolectureEnded)).catch(() => false);
}

async function readMediaState(frame) {
  return frame.evaluate(({ videoSelector, audioSelector, timeSelector }) => {
    const media = document.querySelector(videoSelector) || (audioSelector ? document.querySelector(audioSelector) : null);
    const timeIndicator = timeSelector ? document.querySelector(timeSelector) : null;

    if (!media) {
      return {
        missing: true,
        currentTime: 0,
        duration: 0,
        ended: false,
        paused: true,
        readyState: 0,
        timeText: ""
      };
    }

    return {
      missing: false,
      currentTime: Number(media.currentTime || 0),
      duration: Number(media.duration || 0),
      ended: Boolean(media.ended),
      paused: Boolean(media.paused),
      readyState: Number(media.readyState || 0),
      timeText: String(timeIndicator ? timeIndicator.textContent || "" : "").replace(/\s+/g, " ").trim()
    };
  }, {
    videoSelector: selectors.player.video_element,
    audioSelector: selectors.player.audio_element,
    timeSelector: selectors.player.time_indicator
  });
}

async function startPlayback(frame) {
  const playButtonSelector = selectors.player.play_button;

  if (playButtonSelector) {
    const playButton = frame.locator(playButtonSelector).first();
    const visible = await playButton.isVisible().catch(() => false);
    if (visible) {
      await playButton.click({
        force: true
      }).catch(() => {});
    }
  }

  await frame.evaluate(({ videoSelector, audioSelector }) => {
    const media = document.querySelector(videoSelector) || (audioSelector ? document.querySelector(audioSelector) : null);
    if (media && typeof media.play === "function") {
      const result = media.play();
      if (result && typeof result.catch === "function") {
        result.catch(() => {});
      }
    }
  }, {
    videoSelector: selectors.player.video_element,
    audioSelector: selectors.player.audio_element
  }).catch(() => {});
}

async function waitForPlaybackStart(page, frame, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15000;
  const startedAt = Date.now();
  let lastMediaState = null;

  while (Date.now() - startedAt < timeoutMs) {
    await ensureSessionAlive(page);
    lastMediaState = await readMediaState(frame);

    if (
      lastMediaState.ended ||
      lastMediaState.currentTime > 0 ||
      !lastMediaState.paused
    ) {
      return {
        started: true,
        mediaState: lastMediaState
      };
    }

    if (lastMediaState.paused && !lastMediaState.ended) {
      await startPlayback(frame);
    }

    await delay(1000);
  }

  return {
    started: false,
    mediaState: lastMediaState
  };
}

async function readLectureProgress(page, lectureEntry) {
  const statusLocator = page.locator(selectors.lecture_list.status_badge).nth(lectureEntry.index);
  const progressFillLocator = page.locator(selectors.lecture_list.progress_fill).nth(lectureEntry.index);

  const statusText = normalizeText(await statusLocator.textContent().catch(() => ""));
  const dataPer = await statusLocator.getAttribute("data-per").catch(() => "");
  const fillStyle = await progressFillLocator.getAttribute("style").catch(() => "");

  return {
    statusText,
    percent: parsePercent(dataPer, fillStyle, statusText)
  };
}

async function monitorLectureCompletion(page, lectureEntry, options = {}) {
  const frame = await getPlayerFrame(page);
  const expectedEndSeconds = parseTimeToSeconds(lectureEntry.endTime);
  const maxWatchMs = options.maxWatchMs ?? Number.POSITIVE_INFINITY;
  const watchStartedAt = Date.now();
  let lastSignature = "";
  let lastMovementAt = Date.now();

  await attachEndedListener(frame);
  await startPlayback(frame);

  while (true) {
    await ensureSessionAlive(page);

    const [endedByEvent, mediaState, progressState] = await Promise.all([
      readEndedEventState(frame),
      readMediaState(frame),
      readLectureProgress(page, lectureEntry)
    ]);

    if (mediaState.missing) {
      throw new Error("Playable media element disappeared while monitoring playback");
    }

    const currentSeconds = parseTimeToSeconds(mediaState.timeText) ?? Math.floor(mediaState.currentTime || 0);
    const signature = `${progressState.percent ?? "na"}:${currentSeconds}`;

    if (endedByEvent || mediaState.ended) {
      return {
        strategy: "ended-event",
        progressState,
        mediaState
      };
    }

    if (typeof progressState.percent === "number" && progressState.percent >= 95) {
      return {
        strategy: "progress-polling",
        progressState,
        mediaState
      };
    }

    if (expectedEndSeconds !== null && currentSeconds !== null && Math.abs(expectedEndSeconds - currentSeconds) <= 2) {
      return {
        strategy: "time-text",
        progressState,
        mediaState
      };
    }

    if (signature !== lastSignature) {
      lastSignature = signature;
      lastMovementAt = Date.now();
    } else if (Date.now() - lastMovementAt >= 30000) {
      throw new PlaybackStalledError(`Playback stalled on lecture ${lectureEntry.lecture_no}`);
    }

    if (mediaState.paused && !mediaState.ended) {
      await startPlayback(frame);
    }

    if (Date.now() - watchStartedAt >= maxWatchMs) {
      return {
        strategy: "watch-timeout",
        progressState,
        mediaState
      };
    }

    await delay(2000);
  }
}

async function recordLectureCompletion(subject, lectureEntry, completionResult) {
  await state.addCompleted({
    subject_id: subject.id,
    subject_name: subject.name,
    week: getActiveWeekNo(),
    lecture_no: lectureEntry.lecture_no,
    lecture_title: lectureEntry.title,
    completion_strategy: completionResult.strategy,
    elapsed_ms: completionResult.elapsed_ms ?? null,
    final_percent: completionResult.progressState?.percent ?? null,
    final_status_text: completionResult.progressState?.statusText ?? null,
    final_time_text: completionResult.mediaState?.timeText ?? null
  });
}

async function playLectureOnce(session, subject, lectureNo) {
  const lectureStartedAt = Date.now();
  await openSubjectLectureRoom(session.page, subject);

  const lectureEntry = await getLectureEntry(session.page, lectureNo);
  await logRunEvent("lecture_started", {
    subject_id: subject.id,
    subject_name: subject.name,
    lecture_no: lectureNo,
    lecture_title: lectureEntry.title,
    initial_percent: lectureEntry.percent,
    initial_status_text: lectureEntry.statusText,
    start_time_text: lectureEntry.startTime,
    end_time_text: lectureEntry.endTime
  });

  if (isLectureCompleted(lectureEntry)) {
    const elapsedMs = Date.now() - lectureStartedAt;
    await recordLectureCompletion(subject, lectureEntry, {
      strategy: "already-complete",
      elapsed_ms: elapsedMs,
      progressState: {
        percent: lectureEntry.percent,
        statusText: lectureEntry.statusText
      },
      mediaState: {
        timeText: lectureEntry.endTime || lectureEntry.startTime || null
      }
    });
    await logRunEvent("lecture_skipped", {
      subject_id: subject.id,
      subject_name: subject.name,
      lecture_no: lectureNo,
      lecture_title: lectureEntry.title,
      elapsed_ms: elapsedMs,
      initial_percent: lectureEntry.percent,
      initial_status_text: lectureEntry.statusText
    });
    return {
      skipped: true,
      lectureEntry,
      elapsed_ms: elapsedMs
    };
  }

  await clickLectureButton(session.page, lectureEntry);
  const completionResult = await monitorLectureCompletion(session.page, lectureEntry);
  completionResult.elapsed_ms = Date.now() - lectureStartedAt;
  await recordLectureCompletion(subject, lectureEntry, completionResult);
  await saveCookies(session.context);
  await logRunEvent("lecture_completed", {
    subject_id: subject.id,
    subject_name: subject.name,
    lecture_no: lectureNo,
    lecture_title: lectureEntry.title,
    elapsed_ms: completionResult.elapsed_ms,
    completion_strategy: completionResult.strategy,
    final_percent: completionResult.progressState?.percent ?? null,
    final_status_text: completionResult.progressState?.statusText ?? null,
    final_time_text: completionResult.mediaState?.timeText ?? null
  });

  return {
    skipped: false,
    lectureEntry,
    completionResult,
    elapsed_ms: completionResult.elapsed_ms
  };
}

async function returnToLectureList(page) {
  await ensureSessionAlive(page);

  const currentWeekVisible = await hasVisible(page.locator(selectors.lecture_list.week_row));
  const currentLectureCount = await page.locator(selectors.lecture_list.lecture_item).count().catch(() => 0);
  if (currentWeekVisible && currentLectureCount >= settings.course.lectures_per_week) {
    const weekSelected = await selectWeek(page, getActiveWeekNo());
    if (!weekSelected) {
      throw new Error(`Failed to re-select week ${getActiveWeekNo()} while returning to lecture list`);
    }
    await waitForWeekLectureList(page, getActiveWeekNo());
    return;
  }

  if (selectors.lecture_list.lecture_room_menu) {
    const lectureRoomMenu = page.locator(selectors.lecture_list.lecture_room_menu).first();
    const menuVisible = await lectureRoomMenu.isVisible().catch(() => false);

    if (menuVisible) {
      await randomDelay();
      await Promise.allSettled([
        page.waitForLoadState("domcontentloaded", {
          timeout: 30000
        }),
        lectureRoomMenu.click()
      ]);

      await waitForPageReady(page, selectors.lecture_list.week_row);
      await ensureSessionAlive(page);

      const weekSelected = await selectWeek(page, getActiveWeekNo());
      if (!weekSelected) {
        throw new Error(`Failed to select week ${getActiveWeekNo()} after lecture room menu navigation`);
      }

      await waitForWeekLectureList(page, getActiveWeekNo());
      return;
    }
  }

  await page.goBack({
    waitUntil: "domcontentloaded",
    timeout: 30000
  }).catch(() => {});
  await waitForPageReady(page, selectors.lecture_list.lecture_item);
  await ensureSessionAlive(page);

  const weekSelected = await selectWeek(page, getActiveWeekNo());
  if (!weekSelected) {
    throw new Error(`Failed to select week ${getActiveWeekNo()} after browser back navigation`);
  }

  await waitForWeekLectureList(page, getActiveWeekNo());
}

async function playLectureInRoom(session, subject, lectureNo) {
  const lectureStartedAt = Date.now();
  const lectureEntry = await getLectureEntry(session.page, lectureNo);

  await logRunEvent("lecture_started", {
    subject_id: subject.id,
    subject_name: subject.name,
    lecture_no: lectureNo,
    lecture_title: lectureEntry.title,
    initial_percent: lectureEntry.percent,
    initial_status_text: lectureEntry.statusText,
    start_time_text: lectureEntry.startTime,
    end_time_text: lectureEntry.endTime
  });

  if (isLectureCompleted(lectureEntry)) {
    const elapsedMs = Date.now() - lectureStartedAt;
    await recordLectureCompletion(subject, lectureEntry, {
      strategy: "already-complete",
      elapsed_ms: elapsedMs,
      progressState: {
        percent: lectureEntry.percent,
        statusText: lectureEntry.statusText
      },
      mediaState: {
        timeText: lectureEntry.endTime || lectureEntry.startTime || null
      }
    });
    await logRunEvent("lecture_skipped", {
      subject_id: subject.id,
      subject_name: subject.name,
      lecture_no: lectureNo,
      lecture_title: lectureEntry.title,
      elapsed_ms: elapsedMs,
      initial_percent: lectureEntry.percent,
      initial_status_text: lectureEntry.statusText
    });
    return {
      skipped: true,
      lectureEntry,
      elapsed_ms: elapsedMs
    };
  }

  await clickLectureButton(session.page, lectureEntry);
  const completionResult = await monitorLectureCompletion(session.page, lectureEntry);
  completionResult.elapsed_ms = Date.now() - lectureStartedAt;
  await recordLectureCompletion(subject, lectureEntry, completionResult);
  await saveCookies(session.context);
  await logRunEvent("lecture_completed", {
    subject_id: subject.id,
    subject_name: subject.name,
    lecture_no: lectureNo,
    lecture_title: lectureEntry.title,
    elapsed_ms: completionResult.elapsed_ms,
    completion_strategy: completionResult.strategy,
    final_percent: completionResult.progressState?.percent ?? null,
    final_status_text: completionResult.progressState?.statusText ?? null,
    final_time_text: completionResult.mediaState?.timeText ?? null
  });

  await returnToLectureList(session.page);

  return {
    skipped: false,
    lectureEntry,
    completionResult,
    elapsed_ms: completionResult.elapsed_ms
  };
}

async function playLectureWithRetries(session, subject, lectureNo) {
  let activeSession = session;
  let lastError;

  for (let attempt = 1; attempt <= settings.retry.max_retries; attempt += 1) {
    const previousError = lastError ? lastError.message : null;
    await state.update({
      status: attempt === 1 ? "playing" : "retrying",
      current_subject: subject.name,
      current_week: getActiveWeekNo(),
      current_lecture: lectureNo,
      last_error: previousError
    });

    try {
      const result = await playLectureInRoom(activeSession, subject, lectureNo);
      return {
        session: activeSession,
        result
      };
    } catch (error) {
      lastError = error;
      await captureNavigationFailure(activeSession?.page, {
        stage: "lecture_play",
        subjectId: subject.id,
        subjectName: subject.name,
        error,
        attemptNo: attempt
      });
      const screenshotPath = await takeErrorScreenshot(activeSession?.page, subject, lectureNo, `attempt${attempt}_error`);
      await logRunEvent("lecture_attempt_failed", {
        subject_id: subject.id,
        subject_name: subject.name,
        lecture_no: lectureNo,
        attempt,
        error: error.message,
        screenshot_path: screenshotPath
      });

      await state.update({
        status: "retrying",
        current_subject: subject.name,
        current_week: getActiveWeekNo(),
        current_lecture: lectureNo,
        last_error: error.message
      });

      if (attempt >= settings.retry.max_retries) {
        break;
      }

      if (error instanceof SessionExpiredError) {
        activeSession = await refreshAuthenticatedSession(activeSession);
        await openSubjectLectureRoom(activeSession.page, subject);
        const weekSelected = await selectWeek(activeSession.page, getActiveWeekNo());
        if (!weekSelected) {
          throw new Error(`Failed to select week ${getActiveWeekNo()} for ${subject.name} after re-authentication`);
        }
        await waitForWeekLectureList(activeSession.page, getActiveWeekNo());
      } else if (error instanceof PlaybackStalledError) {
        await activeSession.page.reload({
          waitUntil: "domcontentloaded",
          timeout: 60000
        }).catch(() => {});
        const weekSelected = await selectWeek(activeSession.page, getActiveWeekNo()).catch(() => false);
        if (!weekSelected) {
          await openSubjectLectureRoom(activeSession.page, subject).catch(() => {});
          const recoveredWeekSelected = await selectWeek(activeSession.page, getActiveWeekNo()).catch(() => false);
          if (!recoveredWeekSelected) {
            throw new Error(`Failed to restore week ${getActiveWeekNo()} after playback reload for ${subject.name}`);
          }
        }
        await waitForWeekLectureList(activeSession.page, getActiveWeekNo()).catch(() => {});
      } else {
        await returnToLectureList(activeSession.page).catch(async () => {
          await goToDashboard(activeSession.page).catch(() => {});
          await openSubjectLectureRoom(activeSession.page, subject).catch(() => {});
          await selectWeek(activeSession.page, getActiveWeekNo()).catch(() => {});
          await waitForWeekLectureList(activeSession.page, getActiveWeekNo()).catch(() => {});
        });
      }

      await delay(settings.retry.retry_delay_ms ?? 5000);
      await randomDelay();
    }
  }

  throw lastError;
}

async function playSubjectLectures(session, subject) {
  let activeSession = session;
  let skippedCount = 0;
  let playedCount = 0;
  let failedCount = 0;
  const failures = [];
  const subjectStartedAt = Date.now();

  await logRunEvent("subject_started", {
    subject_id: subject.id,
    subject_name: subject.name,
    week: getActiveWeekNo()
  });

  try {
    await openSubjectLectureRoom(activeSession.page, subject);
  } catch (error) {
    if (!(error instanceof SessionExpiredError)) {
      throw error;
    }

    activeSession = await refreshAuthenticatedSession(activeSession);
    await openSubjectLectureRoom(activeSession.page, subject);
  }

  const initialWeekSelected = await selectWeek(activeSession.page, getActiveWeekNo());
  if (!initialWeekSelected) {
    throw new Error(`Failed to select week ${getActiveWeekNo()} for ${subject.name}`);
  }
  await waitForWeekLectureList(activeSession.page, getActiveWeekNo());

  for (let lectureNo = 1; lectureNo <= settings.course.lectures_per_week; lectureNo += 1) {
    try {
      const outcome = await playLectureWithRetries(activeSession, subject, lectureNo);
      activeSession = outcome.session;
      if (outcome.result?.skipped) {
        skippedCount += 1;
      } else {
        playedCount += 1;
      }
    } catch (error) {
      failedCount += 1;
      failures.push({
        subject_id: subject.id,
        subject_name: subject.name,
        lecture_no: lectureNo,
        error: error.message
      });
      await logRunEvent("lecture_failed_final", {
        subject_id: subject.id,
        subject_name: subject.name,
        lecture_no: lectureNo,
        error: error.message
      });

      try {
        await openSubjectLectureRoom(activeSession.page, subject);
        const weekSelected = await selectWeek(activeSession.page, getActiveWeekNo());
        if (!weekSelected) {
          throw new Error(`Failed to select week ${getActiveWeekNo()} for ${subject.name} during subject recovery`);
        }
        await waitForWeekLectureList(activeSession.page, getActiveWeekNo());
      } catch (recoveryError) {
        if (recoveryError instanceof SessionExpiredError) {
          activeSession = await refreshAuthenticatedSession(activeSession);
          await openSubjectLectureRoom(activeSession.page, subject);
          const weekSelected = await selectWeek(activeSession.page, getActiveWeekNo());
          if (!weekSelected) {
            throw new Error(`Failed to select week ${getActiveWeekNo()} for ${subject.name} after subject recovery re-authentication`);
          }
          await waitForWeekLectureList(activeSession.page, getActiveWeekNo());
        }
      }
    }
  }

  const subjectElapsedMs = Date.now() - subjectStartedAt;
  await sendTelegramMessage([
    `✅ [${subject.name}] ${getActiveWeekNo()}주차 수강 완료`,
    `재생: ${playedCount} | 스킵: ${skippedCount} | 실패: ${failedCount}`,
    `소요: ${formatDuration(subjectElapsedMs)}`
  ].join("\n"));

  await logRunEvent("subject_completed", {
    subject_id: subject.id,
    subject_name: subject.name,
    skipped_count: skippedCount,
    played_count: playedCount,
    failed_count: failedCount,
    elapsed_ms: subjectElapsedMs
  });

  return {
    session: activeSession,
    skippedCount,
    playedCount,
    failedCount,
    failures,
    elapsedMs: subjectElapsedMs
  };
}

async function collectMissingLectures(session) {
  let activeSession = session;
  const missingLectures = [];

  await state.update({
    status: "verifying",
    current_subject: null,
    current_week: getActiveWeekNo(),
    current_lecture: null,
    last_error: null
  });

  for (const subject of settings.subjects) {
    try {
      await openSubjectLectureRoom(activeSession.page, subject);
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) {
        throw error;
      }

      activeSession = await refreshAuthenticatedSession(activeSession);
      await openSubjectLectureRoom(activeSession.page, subject);
    }

    const weekSelected = await selectWeek(activeSession.page, getActiveWeekNo());
    if (!weekSelected) {
      throw new Error(`Failed to select week ${getActiveWeekNo()} for ${subject.name} during verification`);
    }

    await waitForWeekLectureList(activeSession.page, getActiveWeekNo());

    const lectureEntries = await readLectureEntries(activeSession.page);

    for (const lectureEntry of lectureEntries) {
      if (!isLectureCompleted(lectureEntry)) {
        missingLectures.push({
          subject,
          lecture_no: lectureEntry.lecture_no,
          lecture_title: lectureEntry.title
        });
      }
    }
  }

  return {
    session: activeSession,
    missingLectures
  };
}

async function verifyCompletion(session) {
  let activeSession = session;

  for (let pass = 1; pass <= 2; pass += 1) {
    const verification = await collectMissingLectures(activeSession);
    activeSession = verification.session;
    await logRunEvent("verification_pass", {
      pass,
      missing_count: verification.missingLectures.length,
      missing_lectures: verification.missingLectures.map((missing) => ({
        subject_id: missing.subject.id,
        subject_name: missing.subject.name,
        lecture_no: missing.lecture_no,
        lecture_title: missing.lecture_title
      }))
    });

    if (!verification.missingLectures.length) {
      return {
        session: activeSession,
        missingLectures: []
      };
    }

    for (const missing of verification.missingLectures) {
      await logRunEvent("verification_replay_started", {
        pass,
        subject_id: missing.subject.id,
        subject_name: missing.subject.name,
        lecture_no: missing.lecture_no,
        lecture_title: missing.lecture_title
      });
      const replay = await playLectureWithRetries(activeSession, missing.subject, missing.lecture_no);
      activeSession = replay.session;
    }
  }

  const finalVerification = await collectMissingLectures(activeSession);
  await logRunEvent("verification_final", {
    missing_count: finalVerification.missingLectures.length,
    missing_lectures: finalVerification.missingLectures.map((missing) => ({
      subject_id: missing.subject.id,
      subject_name: missing.subject.name,
      lecture_no: missing.lecture_no,
      lecture_title: missing.lecture_title
    }))
  });
  return {
    session: finalVerification.session,
    missingLectures: finalVerification.missingLectures
  };
}

async function runPlayback(options = {}) {
  runtimeContext.weekNo = await state.getCurrentWeek(options.weekNo);
  runtimeContext.sendTelegram = options.sendTelegram !== false;
  const allowAutoLogin = options.allowAutoLogin !== false;
  const profileKey = options.profileKey || "playback";
  const owner = options.owner || profileKey;
  let session;
  let totalSkippedCount = 0;
  let totalPlayedCount = 0;
  let totalFailedCount = 0;
  const failures = [];
  const runStartedAt = Date.now();

  try {
    await logRunEvent("run_started", {
      week: getActiveWeekNo(),
      subject_count: settings.subjects.length,
      lectures_per_week: settings.course.lectures_per_week,
      run_log_path: runLogPath
    });
    await state.update({
      status: "starting",
      current_subject: null,
      current_week: getActiveWeekNo(),
      current_lecture: null,
      last_error: null
    });

    session = await ensureAuthenticatedSession({
      allowAutoLogin,
      profileKey,
      owner
    });

    for (const subject of settings.subjects) {
      await state.update({
        status: "playing",
        current_subject: subject.name,
        current_week: getActiveWeekNo(),
        current_lecture: null,
        last_error: null
      });

      const subjectOutcome = await playSubjectLectures(session, subject);
      session = subjectOutcome.session;
      totalSkippedCount += subjectOutcome.skippedCount;
      totalPlayedCount += subjectOutcome.playedCount;
      totalFailedCount += subjectOutcome.failedCount;
      failures.push(...subjectOutcome.failures);
    }

    const verification = await verifyCompletion(session);
    session = verification.session;
    totalFailedCount += verification.missingLectures.length;
    failures.push(...verification.missingLectures.map((missing) => ({
      subject_id: missing.subject.id,
      subject_name: missing.subject.name,
      lecture_no: missing.lecture_no,
      lecture_title: missing.lecture_title,
      error: "Verification failed"
    })));

    await sendTelegramMessage([
      `🎉 ${getActiveWeekNo()}주차 전 과목 수강 완료!`,
      `총 재생: ${totalPlayedCount} | 스킵: ${totalSkippedCount} | 실패: ${totalFailedCount}`,
      `총 소요: ${formatDuration(Date.now() - runStartedAt)}`
    ].join("\n"));
    await state.update({
      status: totalFailedCount > 0 ? "completed_with_failures" : "completed",
      current_subject: null,
      current_week: getActiveWeekNo(),
      current_lecture: null,
      last_error: totalFailedCount > 0 ? `${totalFailedCount} lecture(s) failed` : null
    });

    await saveCookies(session.context);
    await logRunEvent("run_completed", {
      total_played_count: totalPlayedCount,
      total_skipped_count: totalSkippedCount,
      total_failed_count: totalFailedCount,
      failures,
      missing_lectures: verification.missingLectures,
      elapsed_ms: Date.now() - runStartedAt,
      run_log_path: runLogPath
    });
    return {
      ok: totalFailedCount === 0,
      weekNo: getActiveWeekNo(),
      totalPlayedCount,
      totalSkippedCount,
      totalFailedCount,
      failures,
      missingLectures: verification.missingLectures,
      elapsedMs: Date.now() - runStartedAt,
      runLogPath
    };
  } catch (error) {
    const screenshotPath = await takeErrorScreenshot(session?.page, null, null, "fatal_error");
    await state.update({
      status: "failed",
      current_subject: null,
      current_week: getActiveWeekNo(),
      current_lecture: null,
      last_error: error.message
    }).catch(() => {});
    await logRunEvent("run_failed", {
      error: error.message,
      screenshot_path: screenshotPath,
      run_log_path: runLogPath
    }).catch(() => {});
    return {
      ok: false,
      weekNo: getActiveWeekNo(),
      totalPlayedCount,
      totalSkippedCount,
      totalFailedCount,
      failures,
      missingLectures: [],
      elapsedMs: Date.now() - runStartedAt,
      runLogPath,
      error: error.message,
      screenshotPath
    };
  } finally {
    if (session?.context) {
      await session.context.close().catch(() => {});
    }
  }
}

async function main() {
  const result = await runPlayback();
  if (!result.ok) {
    console.error(`play_lectures FAIL: ${result.error || `${result.totalFailedCount} lecture(s) failed`}`);
    process.exitCode = 1;
    return;
  }
  console.log("play_lectures OK");
}

if (require.main === module) {
  main();
}

module.exports = {
  attachEndedListener,
  isLectureCompleted,
  readEndedEventState,
  SessionExpiredError,
  clickLectureButton,
  buildLecturePlan,
  collectMissingLectures,
  ensureAuthenticatedSession,
  findSubjectById,
  getLectureEntry,
  getPlayerFrame,
  main,
  monitorLectureCompletion,
  openSubjectLectureRoom,
  playLectureInRoom,
  readLectureProgress,
  runPlayback,
  readMediaState,
  readLectureEntries,
  returnToLectureList,
  saveCookies,
  selectWeek,
  startPlayback,
  verifyCompletion,
  waitForPlaybackStart
};
