const fs = require("fs/promises");
const path = require("path");

const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const { resolveDataDir } = require(path.join(__dirname, "profile_manager.js"));

const projectRoot = path.resolve(__dirname, "..");
const diagnosticsLogDir = resolveDataDir("logs");

function formatDateStamp(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function formatTimeStamp(date = new Date()) {
  return date.toLocaleTimeString("en-GB", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Asia/Seoul"
  }).replace(/:/g, "");
}

function sanitizeStage(value) {
  return String(value || "unknown_stage")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9_-]/g, "_") || "unknown_stage";
}

function defaultSelectorMap() {
  return {
    weekRow: selectors.lecture_list?.week_row || "",
    lectureRoomMenu: selectors.lecture_list?.lecture_room_menu || "",
    noticeMenu: selectors.notice?.notice_menu || "",
    materialMenu: selectors.materials?.menu_tab || ""
  };
}

function normalizeErrorMessage(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error || "Unknown navigation failure");
}

function normalizeErrorStack(error) {
  const stack = error instanceof Error ? error.stack : null;
  if (!stack) {
    return null;
  }
  return stack.split("\n").slice(0, 5).join("\n");
}

async function safePageUrl(page) {
  try {
    if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
      return null;
    }
    return typeof page.url === "function" ? page.url() : null;
  } catch {
    return null;
  }
}

async function safePageTitle(page) {
  try {
    if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
      return null;
    }
    return typeof page.title === "function" ? await page.title() : null;
  } catch {
    return null;
  }
}

async function safeScreenshot(page, stage) {
  try {
    if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
      return null;
    }

    const now = new Date();
    const relativePath = path.join(
      "data",
      "investigation",
      `nav_fail_${formatDateStamp(now)}_${formatTimeStamp(now)}_${sanitizeStage(stage)}.png`
    );
    const absolutePath = path.join(projectRoot, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await page.screenshot({
      path: absolutePath,
      fullPage: false
    });
    return relativePath;
  } catch {
    return null;
  }
}

async function checkSelectors(page, selectorMap = {}) {
  const result = {};
  const entries = Object.entries(selectorMap);

  for (const [name, selector] of entries) {
    if (!selector || !page || (typeof page.isClosed === "function" && page.isClosed())) {
      result[name] = false;
      continue;
    }

    try {
      const locator = page.locator(selector);
      result[name] = (await locator.count().catch(() => 0)) > 0;
    } catch {
      result[name] = false;
    }
  }

  return result;
}

async function appendDiagnosticLog(report) {
  try {
    const dateStamp = formatDateStamp(new Date(report?.timestamp || Date.now()));
    const logPath = path.join(diagnosticsLogDir, `navigation_failures_${dateStamp}.jsonl`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await fs.appendFile(logPath, `${JSON.stringify(report)}\n`, "utf8");
    return logPath;
  } catch {
    return null;
  }
}

async function captureNavigationFailure(page, context = {}) {
  try {
    const selectorStatus = await checkSelectors(page, defaultSelectorMap());
    const report = {
      timestamp: new Date().toISOString(),
      stage: String(context.stage || "unknown_stage"),
      subjectId: context.subjectId || null,
      subjectName: context.subjectName || null,
      attemptNo: context.attemptNo ?? null,
      currentUrl: await safePageUrl(page),
      pageTitle: await safePageTitle(page),
      selectorStatus,
      errorMessage: normalizeErrorMessage(context.error),
      errorStack: normalizeErrorStack(context.error),
      screenshotPath: await safeScreenshot(page, context.stage)
    };

    await appendDiagnosticLog(report);
    return report;
  } catch {
    return {
      timestamp: new Date().toISOString(),
      stage: String(context.stage || "unknown_stage"),
      subjectId: context.subjectId || null,
      subjectName: context.subjectName || null,
      attemptNo: context.attemptNo ?? null,
      currentUrl: null,
      pageTitle: null,
      selectorStatus: {
        weekRow: false,
        lectureRoomMenu: false,
        noticeMenu: false,
        materialMenu: false
      },
      errorMessage: normalizeErrorMessage(context.error),
      errorStack: normalizeErrorStack(context.error),
      screenshotPath: null
    };
  }
}

module.exports = {
  appendDiagnosticLog,
  captureNavigationFailure,
  checkSelectors
};
