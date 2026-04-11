const fs = require("fs/promises");
const path = require("path");
const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const stateManager = require(path.join(__dirname, "..", "modules", "state_manager.js"));
const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const telegram = require(path.join(__dirname, "..", "modules", "telegram_handler.js"));
const notionUploader = require(path.join(__dirname, "..", "modules", "notion_uploader.js"));
const noteGenerator = require(path.join(__dirname, "..", "modules", "note_generator.js"));
const noticeAttachmentPipeline = require(path.join(__dirname, "..", "modules", "notice_attachment_pipeline.js"));
const calendarSync = require(path.join(__dirname, "..", "modules", "calendar_sync.js"));
const { captureNavigationFailure } = require(path.join(__dirname, "..", "modules", "navigation_diagnostics.js"));
const { assessSubjectRoomEntry } = require(path.join(__dirname, "..", "modules", "subject_room_entry.js"));
const { ensureAuthenticatedSession, openSubjectLectureRoom, saveCookies } = require(path.join(__dirname, "play_lectures.js"));
const { resolveDataDir, resolveDataFile } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const noticesHistoryPath = resolveDataFile("notices_history.json");
const reportsDir = resolveDataDir("reports");
const latestNoticeSummaryPath = resolveDataFile("reports/latest_notice_summary.json");

function createEmptyHistory() {
  return {
    last_sync: null,
    processed_notices: []
  };
}

async function loadNoticesHistory() {
  try {
    const raw = await fs.readFile(noticesHistoryPath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      last_sync: parsed.last_sync || null,
      processed_notices: Array.isArray(parsed.processed_notices) ? parsed.processed_notices : []
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return createEmptyHistory();
    }
    throw error;
  }
}

async function saveNoticesHistory(history) {
  await fs.mkdir(path.dirname(noticesHistoryPath), { recursive: true });
  await fs.writeFile(noticesHistoryPath, `${JSON.stringify(history, null, 2)}\n`, "utf8");
}

function buildExternalSyncFailureLogPath(date = new Date()) {
  return resolveDataFile(`logs/external_sync_failures_${date.toISOString().slice(0, 10)}.jsonl`);
}

async function appendExternalSyncFailureLog(entry = {}) {
  const logPath = buildExternalSyncFailureLogPath();
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.appendFile(logPath, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    source: "collect_notices",
    ...entry
  })}\n`, "utf8");
  return logPath;
}

function normalizeDate(value) {
  const match = String(value || "").match(/\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : String(value || "").trim();
}

function historyKey(subjectId, noticeId) {
  return `${subjectId}:${noticeId}`;
}

function buildStoredAttachmentName(fileName, index) {
  const extension = path.extname(String(fileName || ""));
  const baseName = path.basename(String(fileName || `attachment-${index + 1}`), extension)
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || `attachment-${index + 1}`;
  return `${String(index + 1).padStart(2, "0")}_${baseName}${extension}`;
}

function normalizeAttachmentNameCandidate(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/첨부파일\s*:?/g, "")
    .replace(/다운로드/g, "")
    .replace(/파일\s*:?/g, "")
    .replace(/[:|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function deriveAttachmentName(rowText, clickText, index) {
  const normalizedClickText = normalizeAttachmentNameCandidate(clickText);
  const candidates = [
    normalizeAttachmentNameCandidate(rowText).replace(normalizedClickText, "").trim(),
    normalizeAttachmentNameCandidate(rowText),
    normalizedClickText
  ].map((value) => value.trim()).filter(Boolean);

  for (const candidate of candidates) {
    if (candidate && candidate !== "첨부파일" && candidate !== "다운로드") {
      return candidate;
    }
  }

  return `attachment-${index + 1}`;
}

function isPreviewControlText(value) {
  return /미리보기/i.test(String(value || "").trim());
}

function parseBooleanOption(value, defaultValue = false) {
  if (value == null || value === "") {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "y", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "n", "off"].includes(normalized)) {
    return false;
  }
  return defaultValue;
}

function parsePositiveInteger(value, defaultValue = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : defaultValue;
}

function resolveRelativePath(targetPath) {
  if (!targetPath) {
    return null;
  }
  return path.isAbsolute(targetPath) ? targetPath : path.resolve(projectRoot, targetPath);
}

function buildNoticesPageUrl() {
  return settings.notion?.notices_page_id ? `https://notion.so/${settings.notion.notices_page_id}` : null;
}

function buildDashboardResult(overrides = {}) {
  return {
    pageId: settings.notion?.notices_page_id || null,
    pageUrl: buildNoticesPageUrl(),
    importantCount: 0,
    blockCount: 0,
    added: 0,
    total: 0,
    ...overrides
  };
}

function isClosedPageError(error) {
  return /Target page, context or browser has been closed/i.test(String(error?.message || error || ""));
}

async function loadCachedNoticePayload(cachePath) {
  const resolvedPath = resolveRelativePath(cachePath);
  if (!resolvedPath) {
    throw new Error("Cache path is required.");
  }
  const payload = JSON.parse(await fs.readFile(resolvedPath, "utf8"));
  if (Array.isArray(payload)) {
    return {
      cache_path: resolvedPath,
      notices: payload
    };
  }
  return {
    cache_path: resolvedPath,
    notices: Array.isArray(payload.notices) ? payload.notices : []
  };
}

async function saveCachedNoticePayload(cachePath, notices, metadata = {}) {
  const resolvedPath = resolveRelativePath(cachePath);
  if (!resolvedPath) {
    return null;
  }
  await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
  await fs.writeFile(resolvedPath, `${JSON.stringify({
    saved_at: new Date().toISOString(),
    count: notices.length,
    metadata,
    notices
  }, null, 2)}\n`, "utf8");
  return resolvedPath;
}

function resolveSubjectTargets(subjectId) {
  if (!subjectId) {
    return [...(settings.subjects || [])];
  }
  const subject = (settings.subjects || []).find((entry) => entry.id === subjectId);
  if (!subject) {
    throw new Error(`Unknown subject id: ${subjectId}`);
  }
  return [subject];
}

function mergeProcessedNotices(existingNotices, nextNotices) {
  const merged = new Map();
  for (const notice of existingNotices || []) {
    merged.set(historyKey(notice.subject_id, notice.notice_id), notice);
  }
  for (const notice of nextNotices || []) {
    merged.set(historyKey(notice.subject_id, notice.notice_id), notice);
  }
  return [...merged.values()].sort((left, right) => {
    const leftDate = new Date(left.date || left.processed_at || 0).getTime();
    const rightDate = new Date(right.date || right.processed_at || 0).getTime();
    return rightDate - leftDate;
  });
}

function extractNoticeDetailMetadata(lines) {
  const joined = lines.join(" ");
  const author = lines.find((line) => /\((교수|조교)\)/.test(line)) || "";
  const date = normalizeDate(joined);
  return {
    author: author.trim(),
    date
  };
}

const DATE_PATTERNS = [
  /(?<year>20\d{2})\s*년\s*(?<month>\d{1,2})\s*월\s*(?<day>\d{1,2})\s*일(?:\s*\([^)]+\))?/,
  /(?<year>20\d{2})[-./](?<month>\d{1,2})[-./](?<day>\d{1,2})/,
  /(?<month>\d{1,2})\s*월\s*(?<day>\d{1,2})\s*일(?:\s*\([^)]+\))?/,
  /(?<month>\d{1,2})\/(?<day>\d{1,2})/
];

const RANGE_PATTERNS = [
  /(?<startMonth>\d{1,2})\s*월\s*(?<startDay>\d{1,2})\s*일?(?:\s*\([^)]+\))?\s*[~-]\s*(?<endMonth>\d{1,2})\s*월\s*(?<endDay>\d{1,2})\s*일?(?:\s*\([^)]+\))?/,
  /(?<startMonth>\d{1,2})\/(?<startDay>\d{1,2})\s*[~-]\s*(?<endMonth>\d{1,2})\/(?<endDay>\d{1,2})/,
  /(?<month>\d{1,2})\s*월\s*(?<startDay>\d{1,2})\s*일?(?:\s*\([^)]+\))?\s*[~-]\s*(?<endDay>\d{1,2})\s*일?(?:\s*\([^)]+\))?/
];

const DATE_TIME_RANGE_PATTERNS = [
  /(?<startMonth>\d{1,2})\s*월\s*(?<startDay>\d{1,2})\s*일?(?:\s*\([^)]+\))?\s*(?<startHour>\d{1,2}):(?<startMinute>\d{2})\s*[~-]\s*(?<endMonth>\d{1,2})\s*월\s*(?<endDay>\d{1,2})\s*일?(?:\s*\([^)]+\))?\s*(?<endHour>\d{1,2}):(?<endMinute>\d{2})/
];

const TIME_PATTERNS = [
  /(?<period>오전|오후)\s*(?<hour>\d{1,2})\s*시(?:\s*(?<minute>\d{1,2})\s*분?)?/,
  /(?<hour>\d{1,2}):(?<minute>\d{2})/,
  /(?<period>AM|PM)\s*(?<hour>\d{1,2})(?::(?<minute>\d{2}))?/i
];

const TIME_RANGE_PATTERNS = [
  /(?<startHour>\d{1,2}):(?<startMinute>\d{2})\s*[~-]\s*(?<endHour>\d{1,2}):(?<endMinute>\d{2})/,
  /(?<startPeriod>오전|오후)\s*(?<startHour>\d{1,2})\s*시(?:\s*(?<startMinute>\d{1,2})\s*분?)?\s*[~-]\s*(?<endPeriod>오전|오후)\s*(?<endHour>\d{1,2})\s*시(?:\s*(?<endMinute>\d{1,2})\s*분?)?/,
  /(?<startPeriod>AM|PM)\s*(?<startHour>\d{1,2})(?::(?<startMinute>\d{2}))?\s*[~-]\s*(?<endPeriod>AM|PM)\s*(?<endHour>\d{1,2})(?::(?<endMinute>\d{2}))?/i
];

const SCHEDULE_SKIP_PATTERNS = [
  /^없음$/,
  /^게시일\s*:/,
  /^등록일\s*:/,
  /^문의(?:\s|$)/,
  /^문의 가능 시간\s*:/,
  /^Zoom 링크\s*:/i,
  /^회의 ID\s*:/,
  /^암호\s*:/,
  /^현장 장소\s*:/
];

const SCHEDULE_DEPRIORITIZE_PATTERNS = [
  /신청\s*기간/,
  /입장\s*가능\s*시간/
];

const SCHEDULE_PRIORITY_PATTERNS = [
  /시험\s*일시/,
  /시험\s*기간/,
  /특강\s*일시/,
  /수업\s*일시/,
  /진행\s*일정/,
  /제출\s*마감/,
  /마감\s*일/,
  /제출\s*일/,
  /일정\s*:/,
  /일시\s*:/,
  /퀴즈/,
  /시험/,
  /과제/,
  /특강/,
  /참여수업/
];

const CALENDAR_CATEGORY_LABELS = {
  exam: "📝 시험",
  assignment: "📄 과제",
  participation: "🖥️ 참여수업",
  practice: "🔬 실습"
};

const CALENDAR_REMINDERS = {
  exam: [{ method: "popup", minutes: 1440 }, { method: "popup", minutes: 60 }],
  assignment: [{ method: "popup", minutes: 1440 }, { method: "popup", minutes: 180 }],
  participation: [{ method: "popup", minutes: 60 }, { method: "popup", minutes: 30 }],
  practice: [{ method: "popup", minutes: 60 }, { method: "popup", minutes: 30 }]
};

const CALENDAR_FALLBACK_KEYWORDS = {
  exam: ["시험", "중간고사", "기말고사", "퀴즈", "온라인시험", "시험일시", "시험기간"],
  assignment: ["과제", "레포트", "보고서", "제출", "마감"],
  participation: ["참여수업", "실시간", "화상", "zoom", "줌", "출석인정", "출석 인정", "수업일시"],
  practice: ["실습"]
};

const CALENDAR_FALLBACK_EXCLUDE_PATTERNS = [
  /강의자료/,
  /숙지사항/,
  /강의실 이용전/,
  /강의실 안내/,
  /오리엔테이션/,
  /조교입니다/,
  /수업 조교/,
  /환영|인사/,
  /반갑습니다/,
  /함께 하는 학문공동체/,
  /한학기동안 같이 공부/,
  /과목에 오신 여러분/,
  /추천 도서|추천도서|추천 영화|영화 추천/,
  /학과홍보|홍보/,
  /민간 자격증|자격증 안내/,
  /특강 안내/,
  /진도율|출석률/,
  /도서|독서/
];

const ALLOWED_CALENDAR_CATEGORIES = new Set(["exam", "assignment", "participation", "practice", "none"]);

function pad2(value) {
  return String(value).padStart(2, "0");
}

function normalizeScheduleText(value) {
  return String(value || "")
    .replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xFF10))
    .replace(/[\u00A0\u2007\u202F\u3000]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractJsonObject(text) {
  const source = String(text || "");
  const fenced = source.match(/```json\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }

  const firstBrace = source.indexOf("{");
  const lastBrace = source.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error("Could not extract JSON object from LLM response");
  }

  return source.slice(firstBrace, lastBrace + 1);
}

function normalizeCalendarCategory(value) {
  const category = String(value || "none").trim().toLowerCase();
  return ALLOWED_CALENDAR_CATEGORIES.has(category) ? category : "none";
}

function normalizeTimeText(value) {
  if (value == null || value === "") {
    return null;
  }

  const match = String(value).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    return null;
  }

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }

  return `${pad2(hour)}:${pad2(minute)}`;
}

function addHour(timeText) {
  const normalized = normalizeTimeText(timeText);
  if (!normalized) {
    return null;
  }

  const [hourText, minuteText] = normalized.split(":");
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const date = new Date(`2000-01-01T${pad2(hour)}:${pad2(minute)}:00+09:00`);
  date.setHours(date.getHours() + 1);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function nextDate(isoDate) {
  const date = new Date(`${isoDate}T00:00:00+09:00`);
  date.setDate(date.getDate() + 1);
  return buildIsoDate(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function normalizeCalendarEventPayload(rawEvent) {
  if (!rawEvent || typeof rawEvent !== "object") {
    return null;
  }

  const deadlineDate = /^20\d{2}-\d{2}-\d{2}$/.test(String(rawEvent.deadline_date || "").trim())
    ? String(rawEvent.deadline_date).trim()
    : null;
  const startTime = normalizeTimeText(rawEvent.start_time);
  const endTime = normalizeTimeText(rawEvent.end_time);
  const isAllDay = rawEvent.is_all_day === true || !startTime;

  if (!deadlineDate) {
    return null;
  }

  return {
    title: String(rawEvent.title || "").trim() || "중요 공지 일정",
    description: String(rawEvent.description || "").trim() || "원문 공지를 확인하세요.",
    deadline_date: deadlineDate,
    start_time: isAllDay ? null : startTime,
    end_time: isAllDay ? null : endTime,
    is_all_day: isAllDay
  };
}

function normalizeCalendarAnalysis(rawAnalysis) {
  const category = normalizeCalendarCategory(rawAnalysis?.category);
  const calendarEvent = normalizeCalendarEventPayload(rawAnalysis?.calendar_event);
  const isImportant = rawAnalysis?.is_important === true && category !== "none";

  return {
    is_important: isImportant,
    reason: String(rawAnalysis?.reason || (calendarEvent ? "중요 일정으로 판단" : "캘린더 등록 대상 아님")).trim(),
    category: isImportant ? category : "none",
    calendar_event: isImportant ? calendarEvent : null
  };
}

function summarizeAnalysisError(error) {
  const message = String(error?.message || error || "LLM 분석 실패");
  if (/OAuth token refresh failed|refresh_token_reused/i.test(message)) {
    return "LLM 인증 실패";
  }
  if (/Could not extract JSON|Unexpected token|JSON/i.test(message)) {
    return "LLM JSON 파싱 실패";
  }
  return message.split("\n")[0].slice(0, 120) || "LLM 분석 실패";
}

function previousDate(isoDate) {
  const date = new Date(`${isoDate}T00:00:00+09:00`);
  date.setDate(date.getDate() - 1);
  return buildIsoDate(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function extractScheduleDates(schedule) {
  const startDate = schedule.start?.date || String(schedule.start?.dateTime || "").slice(0, 10) || null;
  const endDate = schedule.end?.date
    ? previousDate(schedule.end.date)
    : String(schedule.end?.dateTime || "").slice(0, 10) || startDate;
  const startTime = schedule.start?.dateTime ? String(schedule.start.dateTime).slice(11, 16) : null;
  const endTime = schedule.end?.dateTime ? String(schedule.end.dateTime).slice(11, 16) : null;

  return { startDate, endDate, startTime, endTime };
}

function fallbackCategoryScores(text) {
  const examScore = ["시험", "중간고사", "기말고사", "퀴즈", "온라인시험", "시험일시", "시험기간"]
    .filter((keyword) => text.includes(keyword.toLowerCase())).length;
  const assignmentScore = ["과제", "레포트", "보고서", "제출", "마감"]
    .filter((keyword) => text.includes(keyword.toLowerCase())).length;
  const participationScore = ["참여수업", "실시간", "zoom", "줌", "화상", "출석인정", "출석 인정", "수업일시"]
    .filter((keyword) => text.includes(keyword.toLowerCase())).length;
  const practiceScore = text.includes("실습") ? 1 : 0;

  return {
    exam: examScore,
    assignment: assignmentScore,
    participation: participationScore,
    practice: practiceScore
  };
}

function resolveReferenceYear(text, fallbackYear) {
  const explicitYear = normalizeScheduleText(text).match(/(20\d{2})\s*년|(20\d{2})[-./]/);
  return Number(explicitYear?.[1] || explicitYear?.[2] || fallbackYear || new Date().getFullYear());
}

function buildIsoDate(year, month, day) {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function normalizeHour(period, rawHour) {
  let hour = Number(rawHour);
  const source = String(period || "").toLowerCase();

  if (source === "오후" || source === "pm") {
    if (hour < 12) {
      hour += 12;
    }
  } else if ((source === "오전" || source === "am") && hour === 12) {
    hour = 0;
  }

  return hour;
}

function extractDateParts(text, fallbackYear) {
  const source = normalizeScheduleText(text);
  const year = resolveReferenceYear(source, fallbackYear);

  for (const pattern of RANGE_PATTERNS) {
    const match = source.match(pattern);
    if (!match?.groups) {
      continue;
    }
    return {
      year,
      month: Number(match.groups.startMonth || match.groups.month),
      day: Number(match.groups.startDay),
      endMonth: Number(match.groups.endMonth || match.groups.month || match.groups.startMonth),
      endDay: Number(match.groups.endDay),
      range: true
    };
  }

  for (const pattern of DATE_PATTERNS) {
    const match = source.match(pattern);
    if (!match?.groups) {
      continue;
    }
    return {
      year: Number(match.groups.year || year),
      month: Number(match.groups.month),
      day: Number(match.groups.day),
      range: false
    };
  }

  const weekMatch = source.match(/(?<week>\d{1,2})\s*주\s*차/);
  if (weekMatch?.groups?.week) {
    const base = new Date();
    const dayOfWeek = base.getDay() || 7;
    base.setDate(base.getDate() - dayOfWeek + 1);
    base.setHours(9, 0, 0, 0);
    return {
      year: base.getFullYear(),
      month: base.getMonth() + 1,
      day: base.getDate(),
      range: false,
      inferredFromWeek: Number(weekMatch.groups.week)
    };
  }

  return null;
}

function extractTimeParts(text) {
  const source = normalizeScheduleText(text);
  for (const pattern of TIME_PATTERNS) {
    const match = source.match(pattern);
    if (!match?.groups) {
      continue;
    }
    let hour = Number(match.groups.hour);
    const minute = Number(match.groups.minute || 0);
    hour = normalizeHour(match.groups.period, hour);
    return { hour, minute };
  }
  return null;
}

function extractTimeRangeParts(text) {
  const source = normalizeScheduleText(text);
  for (const pattern of TIME_RANGE_PATTERNS) {
    const match = source.match(pattern);
    if (!match?.groups) {
      continue;
    }

    return {
      start: {
        hour: normalizeHour(match.groups.startPeriod, match.groups.startHour),
        minute: Number(match.groups.startMinute || 0)
      },
      end: {
        hour: normalizeHour(match.groups.endPeriod, match.groups.endHour),
        minute: Number(match.groups.endMinute || 0)
      }
    };
  }

  return null;
}

function shouldSkipScheduleCandidate(text) {
  const source = normalizeScheduleText(text);
  return !source || SCHEDULE_SKIP_PATTERNS.some((pattern) => pattern.test(source));
}

function scoreScheduleCandidate(text, sourceKind) {
  const source = normalizeScheduleText(text);
  if (shouldSkipScheduleCandidate(source)) {
    return Number.NEGATIVE_INFINITY;
  }

  let score = 0;

  if (sourceKind === "scheduleSummary") {
    score += 40;
  } else if (sourceKind === "requiredActionSummary") {
    score += 20;
  } else if (sourceKind === "scheduleItem") {
    score += 15;
  } else if (sourceKind === "rawLine") {
    score += 10;
  }

  if (SCHEDULE_PRIORITY_PATTERNS.some((pattern) => pattern.test(source))) {
    score += 30;
  }

  if (SCHEDULE_DEPRIORITIZE_PATTERNS.some((pattern) => pattern.test(source))) {
    score -= 20;
  }

  if (RANGE_PATTERNS.some((pattern) => pattern.test(source))) {
    score += 12;
  }

  if (TIME_RANGE_PATTERNS.some((pattern) => pattern.test(source))) {
    score += 10;
  } else if (TIME_PATTERNS.some((pattern) => pattern.test(source))) {
    score += 5;
  }

  return score;
}

function collectScheduleCandidates(notice, processedNotice) {
  const candidates = [];

  const pushCandidate = (text, sourceKind) => {
    const normalized = normalizeScheduleText(text);
    if (!normalized) {
      return;
    }
    candidates.push({
      text: normalized,
      sourceKind,
      score: scoreScheduleCandidate(normalized, sourceKind)
    });
  };

  pushCandidate(processedNotice?.scheduleSummary, "scheduleSummary");
  pushCandidate(processedNotice?.requiredActionSummary, "requiredActionSummary");

  for (const item of processedNotice?.scheduleItems || []) {
    pushCandidate(item, "scheduleItem");
  }

  for (const attachment of notice?.attachments || []) {
    pushCandidate(attachment.summary?.summary, "attachmentSummary");
    pushCandidate(attachment.summary?.source_excerpt, "attachmentExcerpt");
    for (const item of attachment.summary?.practical_details || []) {
      pushCandidate(item, "attachmentPractical");
    }
    for (const item of attachment.summary?.preserved_points || []) {
      pushCandidate(item, "attachmentPreserved");
    }
  }

  for (const line of String(notice?.content || "").split(/\r?\n/)) {
    pushCandidate(line, "rawLine");
  }

  pushCandidate(notice?.title, "title");

  return candidates
    .filter((candidate) => Number.isFinite(candidate.score))
    .sort((left, right) => right.score - left.score);
}

function extractDateTimeFromText(text, options = {}) {
  const source = normalizeScheduleText(text);
  const explicitDateTimeRange = DATE_TIME_RANGE_PATTERNS
    .map((pattern) => source.match(pattern))
    .find((match) => match?.groups);

  if (explicitDateTimeRange?.groups) {
    const year = resolveReferenceYear(source, options.fallbackYear);
    const startDate = buildIsoDate(year, explicitDateTimeRange.groups.startMonth, explicitDateTimeRange.groups.startDay);
    const endDate = buildIsoDate(year, explicitDateTimeRange.groups.endMonth, explicitDateTimeRange.groups.endDay);
    return {
      allDay: false,
      start: {
        dateTime: `${startDate}T${pad2(explicitDateTimeRange.groups.startHour)}:${pad2(explicitDateTimeRange.groups.startMinute)}:00+09:00`,
        timeZone: settings.schedule?.timezone || "Asia/Seoul"
      },
      end: {
        dateTime: `${endDate}T${pad2(explicitDateTimeRange.groups.endHour)}:${pad2(explicitDateTimeRange.groups.endMinute)}:00+09:00`,
        timeZone: settings.schedule?.timezone || "Asia/Seoul"
      },
      extractedFrom: String(text || "").slice(0, 120)
    };
  }

  const date = extractDateParts(text, options.fallbackYear);
  if (!date) {
    return null;
  }

  const timeRange = extractTimeRangeParts(text);
  const time = timeRange ? timeRange.start : extractTimeParts(text);
  const isoDate = buildIsoDate(date.year, date.month, date.day);
  const rangeEndIsoDate = date.range
    ? buildIsoDate(date.year, date.endMonth || date.month, date.endDay || date.day)
    : isoDate;

  if (!time) {
    const allDayEnd = new Date(`${rangeEndIsoDate}T00:00:00+09:00`);
    allDayEnd.setDate(allDayEnd.getDate() + 1);
    return {
      allDay: true,
      start: { date: isoDate },
      end: { date: buildIsoDate(allDayEnd.getFullYear(), allDayEnd.getMonth() + 1, allDayEnd.getDate()) },
      extractedFrom: String(text || "").slice(0, 120)
    };
  }

  const endTime = timeRange?.end || { hour: (time.hour + 1) % 24, minute: time.minute };
  const endDate = date.range ? rangeEndIsoDate : isoDate;

  return {
    allDay: false,
    start: {
      dateTime: `${isoDate}T${pad2(time.hour)}:${pad2(time.minute)}:00+09:00`,
      timeZone: settings.schedule?.timezone || "Asia/Seoul"
    },
    end: {
      dateTime: `${endDate}T${pad2(endTime.hour)}:${pad2(endTime.minute)}:00+09:00`,
      timeZone: settings.schedule?.timezone || "Asia/Seoul"
    },
    extractedFrom: String(text || "").slice(0, 120)
  };
}

async function extractScheduleWithLLM(notice, processedNotice) {
  const enriched = await noteGenerator.generateNoticeNote({
    notice: {
      subject_id: notice.subject_id,
      subject_name: notice.subject_name,
      notice_id: notice.notice_id,
      title: notice.title,
      date: notice.date,
      author: notice.author,
      content: notice.content,
      url: notice.url
    }
  });
  const fallbackYear = resolveReferenceYear(notice.date, new Date().getFullYear());
  const candidates = collectScheduleCandidates(notice, {
    ...processedNotice,
    ...enriched
  });
  return candidates
    .map((candidate) => extractDateTimeFromText(candidate.text, { fallbackYear }))
    .find(Boolean) || null;
}

function buildCalendarAnalysisPrompt(notice, processedNotice = {}) {
  return `당신은 대학교 공지사항을 분석하는 전문가입니다.

아래 공지사항을 분석하여 JSON으로만 응답하세요. 다른 텍스트는 포함하지 마세요.

## 분석 기준

"캘린더 등록이 필요한 중요 공지"란 학생의 학점에 직접 영향을 미치는 일정이 포함된 공지입니다:
- 시험 (중간고사, 기말고사, 퀴즈, 온라인시험, 평가)
- 레포트/과제 (제출 마감일이 있는 것)
- 참여수업 (실시간 출석이 필요한 수업)
- 실습 (출석이 필요한 실습)

다음은 캘린더에 등록하면 안 됩니다:
- 강의자료 업로드 안내
- 일반 환영 인사, 조교 인사
- 학사 일정 단순 안내 (행동 불필요)
- 진도율/출석률 관련 일반 안내
- 특강 안내 (학점 무관한 경우)

## 공지사항 정보

과목명: ${notice.subject_name}
제목: ${notice.title}
게시일: ${notice.date}
요약: ${processedNotice.overview || "없음"}
필요 조치: ${processedNotice.requiredActionSummary || "없음"}
일정 요약: ${processedNotice.scheduleSummary || "없음"}
내용:
${notice.content || processedNotice.markdown || "(내용 없음)"}

## 응답 형식 (JSON만)

{
  "is_important": true 또는 false,
  "reason": "중요/비중요 판단 이유 (1줄)",
  "category": "exam" | "assignment" | "participation" | "practice" | "none",
  "calendar_event": null 또는 {
    "title": "캘린더에 표시할 제목",
    "description": "상세 내용 요약",
    "deadline_date": "YYYY-MM-DD (마감일 또는 실시일, 게시일이 아님!)",
    "start_time": "HH:MM 또는 null (시간이 명시된 경우만)",
    "end_time": "HH:MM 또는 null",
    "is_all_day": true 또는 false (시간이 없으면 종일 이벤트)
  }
}

중요:
- deadline_date는 반드시 마감일 또는 실시일이어야 합니다. 게시일을 넣지 마세요.
- 마감일이 공지에 명시되지 않았으면 calendar_event를 null로 하세요.
- 날짜를 추측하지 마세요. 공지에 명확히 적힌 날짜만 사용하세요.`;
}

function buildCalendarKeywordFallback(notice, processedNotice = {}, reason = "LLM 호출 실패") {
  const titleText = String(notice.title || processedNotice.summaryTitle || "").toLowerCase();
  const text = [
    notice.title,
    notice.content,
    processedNotice.overview,
    processedNotice.scheduleSummary,
    processedNotice.requiredActionSummary,
    ...(processedNotice.scheduleItems || [])
  ].filter(Boolean).join("\n").toLowerCase();

  if (CALENDAR_FALLBACK_EXCLUDE_PATTERNS.some((pattern) => pattern.test(text))) {
    return {
      is_important: false,
      reason: `${reason} - 키워드 fallback에서 일반 공지로 분류`,
      category: "none",
      calendar_event: null,
      fallback_used: true
    };
  }

  const scores = fallbackCategoryScores(text);
  let category = "none";

  if (/(과제|레포트|보고서)/.test(titleText)) {
    category = "assignment";
  } else if (/(시험|퀴즈|중간고사|기말고사)/.test(titleText)) {
    category = "exam";
  } else if (/(참여수업|실시간|zoom|줌|화상)/.test(titleText)) {
    category = "participation";
  } else if (/실습/.test(titleText)) {
    category = "practice";
  } else {
    const ranked = Object.entries(scores).sort((left, right) => right[1] - left[1]);
    category = ranked[0]?.[1] > 0 ? ranked[0][0] : "none";
  }

  if (category === "none") {
    return {
      is_important: false,
      reason: `${reason} - 키워드 fallback에서도 중요 일정 아님`,
      category: "none",
      calendar_event: null,
      fallback_used: true
    };
  }

  const fallbackYear = resolveReferenceYear(notice.date, new Date().getFullYear());
  const candidateMatch = collectScheduleCandidates(notice, processedNotice)
    .map((candidate) => ({
      candidate,
      schedule: extractDateTimeFromText(candidate.text, { fallbackYear })
    }))
    .find((entry) => entry.schedule) || null;
  const schedule = candidateMatch?.schedule || null;

  if (!schedule) {
    return {
      is_important: true,
      reason: `${reason} - 중요 키워드는 있으나 마감일/실시일을 찾지 못함`,
      category,
      calendar_event: null,
      fallback_used: true
    };
  }

  const { startDate, endDate, startTime, endTime } = extractScheduleDates(schedule);
  const candidateText = String(candidateMatch?.candidate?.text || "");
  const useEndDate = category === "assignment" || /마감|제출일|제출 기간|제출기간/.test(candidateText);
  const deadlineDate = useEndDate ? endDate : startDate;
  const derivedStartTime = schedule.allDay ? null : (useEndDate ? endTime : startTime);
  const derivedEndTime = schedule.allDay ? null : (useEndDate ? endTime : endTime || addHour(startTime));

  if (!deadlineDate) {
    return {
      is_important: true,
      reason: `${reason} - 중요 키워드는 있으나 마감일/실시일을 확정하지 못함`,
      category,
      calendar_event: null,
      fallback_used: true
    };
  }

  return {
    is_important: true,
    reason: `${reason} - 키워드 fallback 사용`,
    category,
    calendar_event: {
      title: processedNotice.summaryTitle || notice.title,
      description: processedNotice.requiredActionSummary || processedNotice.overview || notice.title,
      deadline_date: deadlineDate,
      start_time: derivedStartTime,
      end_time: derivedEndTime,
      is_all_day: schedule.allDay === true
    },
    fallback_used: true
  };
}

function deriveAttachmentCalendarAnalyses(notice, processedNotice = {}) {
  const analyses = [];
  const fallbackYear = resolveReferenceYear(notice.date, new Date().getFullYear());

  for (const attachment of notice.attachments || []) {
    const flags = attachment.summary?.relevant_flags || {};
    const sourceText = [
      attachment.original_name,
      attachment.summary?.summary,
      attachment.summary?.source_excerpt,
      ...(attachment.summary?.practical_details || []),
      ...(attachment.summary?.preserved_points || [])
    ].filter(Boolean).join("\n").toLowerCase();
    let category = "none";
    if (flags.exam || /(시험|퀴즈|중간고사|기말고사|평가)/.test(sourceText)) {
      category = "exam";
    } else if (flags.assignment || /(과제|레포트|보고서|제출|마감)/.test(sourceText)) {
      category = "assignment";
    } else if (flags.attendance || flags.live_class || /(참여도|출석|출결|질의응답|자유게시판|댓글|참여기간|출석인정|참여 방법)/.test(sourceText)) {
      category = "participation";
    }

    if (category === "none") {
      continue;
    }

    const candidateTexts = [
      ...(attachment.summary?.practical_details || []),
      ...(attachment.summary?.preserved_points || []),
      attachment.summary?.summary,
      attachment.summary?.source_excerpt
    ].filter(Boolean);

    const candidateMatch = candidateTexts
      .map((text) => ({ text, schedule: extractDateTimeFromText(text, { fallbackYear }) }))
      .find((entry) => entry.schedule);

    if (!candidateMatch?.schedule) {
      continue;
    }

    const { startDate, endDate, startTime, endTime } = extractScheduleDates(candidateMatch.schedule);
    const candidateText = String(candidateMatch.text || "");
    const useEndDate = category === "assignment"
      || (category === "participation" && /기간|까지|마감|종료/.test(candidateText))
      || /마감|제출/.test(candidateText);
    const deadlineDate = useEndDate ? endDate : startDate;
    const derivedStartTime = candidateMatch.schedule.allDay ? null : (useEndDate ? endTime : startTime);
    const derivedEndTime = candidateMatch.schedule.allDay ? null : (useEndDate ? endTime : endTime || addHour(startTime));

    if (!deadlineDate) {
      continue;
    }

    analyses.push(normalizeCalendarAnalysis({
      is_important: true,
      reason: `첨부파일(${attachment.original_name})에서 일정 추출`,
      category,
      calendar_event: {
        title: `${processedNotice.summaryTitle || notice.title} - ${attachment.original_name}`,
        description: attachment.summary?.summary || processedNotice.overview || notice.title,
        deadline_date: deadlineDate,
        start_time: derivedStartTime,
        end_time: derivedEndTime,
        is_all_day: candidateMatch.schedule.allDay === true
      }
    }));
  }

  return analyses;
}

async function analyzeNoticeForCalendar(notice, processedNotice = {}) {
  const sessionId = `autolecture-calendar:${notice.subject_id || notice.subject_name || "unknown"}:${notice.notice_id || Date.now()}`;

  try {
    const response = await noteGenerator.callOpenClaw(buildCalendarAnalysisPrompt(notice, processedNotice), sessionId);
    return normalizeCalendarAnalysis(JSON.parse(extractJsonObject(response)));
  } catch (error) {
    return normalizeCalendarAnalysis(buildCalendarKeywordFallback(notice, processedNotice, summarizeAnalysisError(error)));
  }
}

function buildCalendarSummaryPrefix(prefix, subjectName, title, categoryLabel = "") {
  return `${prefix} ${categoryLabel || ""} ${title || ""} [${subjectName}]`.replace(/\s+/g, " ").trim();
}

function getCalendarBaseTitle(subjectName, title, categoryLabel = "") {
  return `${categoryLabel || ""} ${title || ""} [${subjectName}]`.replace(/\s+/g, " ").trim();
}

function isMultiDayCalendarEvent(event) {
  if (event?.start?.date && event?.end?.date) {
    return event.start.date !== nextDate(event.start.date) && event.start.date !== event.end.date && nextDate(event.start.date) !== event.end.date;
  }

  if (event?.start?.dateTime && event?.end?.dateTime) {
    return String(event.start.dateTime).slice(0, 10) !== String(event.end.dateTime).slice(0, 10);
  }

  return false;
}

function getDeadlineLabelDate(event) {
  if (event?.end?.date) {
    const deadline = new Date(`${event.end.date}T00:00:00+09:00`);
    deadline.setDate(deadline.getDate() - 1);
    return deadline.toISOString().slice(0, 10);
  }

  if (event?.end?.dateTime) {
    return String(event.end.dateTime).slice(0, 10);
  }

  return null;
}

function buildSplitCalendarEvents(event, subjectName, title, categoryLabel = "") {
  const deadlineDate = getDeadlineLabelDate(event);
  const startLabelDate = event?.start?.date || String(event?.start?.dateTime || "").slice(0, 10);
  const baseDescription = String(event.description || "").trim();
  const sharedDescription = [
    baseDescription,
    startLabelDate ? `시작일: ${startLabelDate}` : null,
    deadlineDate ? `마감일: ${deadlineDate}` : null
  ].filter(Boolean).join("\n\n");

  const startEvent = {
    summary: buildCalendarSummaryPrefix("시작", subjectName, title, categoryLabel),
    description: sharedDescription,
    reminders: event.reminders
  };

  if (event?.start?.date) {
    startEvent.start = { date: event.start.date };
    startEvent.end = { date: nextDate(event.start.date) };
  } else {
    startEvent.start = event.start;
    startEvent.end = {
      dateTime: new Date(new Date(event.start.dateTime).getTime() + 60 * 60 * 1000).toISOString(),
      timeZone: event.start.timeZone || settings.schedule?.timezone || "Asia/Seoul"
    };
  }

  const deadlineEvent = {
    summary: buildCalendarSummaryPrefix("마감", subjectName, title, categoryLabel),
    description: sharedDescription,
    reminders: event.reminders
  };

  if (event?.end?.date) {
    deadlineEvent.start = { date: deadlineDate };
    deadlineEvent.end = { date: nextDate(deadlineDate) };
  } else {
    deadlineEvent.start = event.end;
    deadlineEvent.end = {
      dateTime: new Date(new Date(event.end.dateTime).getTime() + 60 * 60 * 1000).toISOString(),
      timeZone: event.end.timeZone || settings.schedule?.timezone || "Asia/Seoul"
    };
  }

  return [startEvent, deadlineEvent];
}

async function buildCalendarEvent(subjectName, notice, processedNotice, analysis) {
  if (analysis?.calendar_event) {
    const event = analysis.calendar_event;
    const category = normalizeCalendarCategory(analysis.category);
    const categoryLabel = CALENDAR_CATEGORY_LABELS[category] || "";

    if (event.is_all_day || !event.start_time) {
      return {
        summary: buildCalendarSummaryPrefix("마감", subjectName, event.title, categoryLabel),
        base_summary: getCalendarBaseTitle(subjectName, event.title, categoryLabel),
        display_title: event.title,
        category_label: categoryLabel,
        description: [
          event.description,
          `원본 공지: ${notice.title}`,
          `게시일: ${notice.date}`,
          `분류 사유: ${analysis.reason}`
        ].filter(Boolean).join("\n\n"),
        start: { date: event.deadline_date },
        end: { date: nextDate(event.deadline_date) },
        reminders: {
          useDefault: false,
          overrides: CALENDAR_REMINDERS[category] || CALENDAR_REMINDERS.assignment
        }
      };
    }

    return {
      summary: buildCalendarSummaryPrefix("마감", subjectName, event.title, categoryLabel),
      base_summary: getCalendarBaseTitle(subjectName, event.title, categoryLabel),
      display_title: event.title,
      category_label: categoryLabel,
      description: [
        event.description,
        `원본 공지: ${notice.title}`,
        `게시일: ${notice.date}`,
        `분류 사유: ${analysis.reason}`
      ].filter(Boolean).join("\n\n"),
      start: {
        dateTime: `${event.deadline_date}T${event.start_time}:00`,
        timeZone: settings.schedule?.timezone || "Asia/Seoul"
      },
      end: {
        dateTime: `${event.deadline_date}T${event.end_time || addHour(event.start_time)}:00`,
        timeZone: settings.schedule?.timezone || "Asia/Seoul"
      },
      reminders: {
        useDefault: false,
        overrides: CALENDAR_REMINDERS[category] || CALENDAR_REMINDERS.assignment
      }
    };
  }

  const fallbackYear = resolveReferenceYear(notice.date, new Date().getFullYear());
  const candidates = collectScheduleCandidates(notice, processedNotice);
  let schedule = candidates
    .map((candidate) => extractDateTimeFromText(candidate.text, { fallbackYear }))
    .find(Boolean) || null;

  if (!schedule) {
    schedule = await extractScheduleWithLLM(notice, processedNotice).catch(() => null);
  }

  if (!schedule) {
    return null;
  }

  return {
    summary: buildCalendarSummaryPrefix("마감", subjectName, processedNotice.summaryTitle || notice.title),
    base_summary: getCalendarBaseTitle(subjectName, processedNotice.summaryTitle || notice.title),
    display_title: processedNotice.summaryTitle || notice.title,
    category_label: "",
    description: [
      processedNotice.overview || notice.title,
      processedNotice.requiredActionSummary ? `필요 조치: ${processedNotice.requiredActionSummary}` : null,
      `공지 ID: ${notice.notice_id}`,
      notice.url ? `URL: ${notice.url}` : null,
      schedule.extractedFrom ? `일정 추출 근거: ${schedule.extractedFrom}` : null
    ].filter(Boolean).join("\n"),
    start: schedule.start,
    end: schedule.end,
    reminders: calendarSync.buildReminders(calendarSync.classifyEventType(`${processedNotice.category}\n${processedNotice.summaryTitle}`))
  };
}

async function registerCalendarEvent(notice, analysis, processedNotice = notice) {
  if (!analysis.is_important || !analysis.calendar_event) {
    return { registered: false, reason: analysis.reason };
  }

  const event = await buildCalendarEvent(notice.subject_name, notice, processedNotice, analysis);
  if (!event) {
    return { registered: false, reason: "마감일 미명시" };
  }

  const eventDate = analysis.calendar_event.deadline_date;
  if (!eventDate) {
    return { registered: false, reason: "마감일 미명시" };
  }

  const eventsToCreate = isMultiDayCalendarEvent(event)
    ? buildSplitCalendarEvents(event, notice.subject_name, event.display_title || processedNotice.summaryTitle || notice.title, event.category_label || "")
    : [event];

  const createdIds = [];
  const duplicateIds = [];

  for (const eventItem of eventsToCreate) {
    const duplicate = await calendarSync.findDuplicateEvent(
      settings.google_calendar.calendar_id,
      eventItem.summary,
      eventItem.start.dateTime || eventItem.start.date
    );

    if (duplicate) {
      duplicateIds.push(duplicate.id);
      continue;
    }

    const created = await calendarSync.createEvent(settings.google_calendar.calendar_id, eventItem);
    createdIds.push(created.id);
  }

  if (!createdIds.length && duplicateIds.length) {
    return {
      registered: false,
      reason: "중복 이벤트 존재",
      duplicate_event_id: duplicateIds[0],
      duplicate_event_ids: duplicateIds
    };
  }

  return {
    registered: createdIds.length > 0,
    event_id: createdIds[0] || duplicateIds[0] || null,
    event_ids: [...createdIds, ...duplicateIds],
    summary: eventsToCreate.map((item) => item.summary).join(" | "),
    date: eventDate,
    category: analysis.category,
    duplicate_event_id: duplicateIds[0] || null,
    duplicate_event_ids: duplicateIds
  };
}

async function processNoticesForCalendar(newNotices, options = {}) {
  const results = [];
  const sendTelegram = options.sendTelegram === true;
  const seenScheduleKeys = new Set();

  for (const notice of newNotices) {
    const analysis = await analyzeNoticeForCalendar(notice, notice);
    const extraAnalyses = deriveAttachmentCalendarAnalyses(notice, notice);
    const allAnalyses = [analysis, ...extraAnalyses]
      .filter((entry) => entry?.is_important && entry?.calendar_event)
      .filter((entry, index, array) => {
        const key = `${entry.category}|${entry.calendar_event?.deadline_date}|${entry.calendar_event?.title}`;
        return array.findIndex((candidate) => `${candidate.category}|${candidate.calendar_event?.deadline_date}|${candidate.calendar_event?.title}` === key) === index;
      });

    const primaryAnalysis = allAnalyses[0] || analysis;
    notice.calendar_analysis = primaryAnalysis;
    notice.calendar_registered = false;
    notice.importance = allAnalyses.length ? "important" : "general";
    notice.importanceLabel = allAnalyses.length ? "🔴 중요(학점 관련)" : "🟡 일반";
    notice.importanceSource = allAnalyses.length ? "llm-calendar" : notice.importanceSource || "llm";
    notice.calendar_category = primaryAnalysis.category;

    console.log(`[${notice.subject_name}] "${String(notice.title || "").slice(0, 30)}..." -> ${
      allAnalyses.length ? `중요(${allAnalyses.map((entry) => entry.category).join(",")})` : "일반"
    } | ${primaryAnalysis.reason}`);

    const registeredEntries = [];
    const calendarEventIds = [];
    for (const candidate of allAnalyses) {
      const dedupeKey = `${notice.subject_id}|${candidate.category}|${candidate.calendar_event?.deadline_date}|${candidate.calendar_event?.start_time || ''}`;
      if (seenScheduleKeys.has(dedupeKey)) {
        continue;
      }
      const calendarResult = await registerCalendarEvent(notice, candidate, notice);
      if (calendarResult.registered) {
        registeredEntries.push({
          summary: calendarResult.summary,
          date: calendarResult.date,
          category: calendarResult.category,
          event_id: calendarResult.event_id
        });
        calendarEventIds.push(calendarResult.event_id);
        seenScheduleKeys.add(dedupeKey);
      } else if (calendarResult.duplicate_event_id) {
        calendarEventIds.push(calendarResult.duplicate_event_id);
        seenScheduleKeys.add(dedupeKey);
      }
    }

    if (calendarEventIds.length) {
      notice.calendar_event_id = calendarEventIds[0];
      notice.calendar_event_ids = calendarEventIds;
      notice.calendar_registered = registeredEntries.length > 0;
    }

    results.push({
      notice_title: notice.title,
      subject: notice.subject_name,
      ...primaryAnalysis,
      calendar_result: {
        registered: registeredEntries.length > 0,
        registered_entries: registeredEntries,
        event_id: calendarEventIds[0] || null,
        duplicate_event_id: registeredEntries.length ? null : (calendarEventIds[0] || null),
        reason: primaryAnalysis.reason
      }
    });

    if (sendTelegram && registeredEntries.length) {
      for (const entry of registeredEntries) {
        await telegram.send([
          `🚨 [${notice.subject_name}] 중요 공지!`,
          `📋 ${entry.summary}`,
          `📅 ${entry.category === "exam" ? "시험일" : "마감일"}: ${entry.date}`,
          `카테고리: ${entry.category}`,
          "📅 캘린더 자동 등록 완료"
        ].filter(Boolean).join("\n"));
      }
    }
  }

  return results;
}

function buildCalendarRegistrationTelegramMessage(data = {}) {
  const total = Number(data.total ?? data.newNoticeCount ?? 0);
  const important = Number(data.important ?? data.importantCount ?? 0);
  const registeredEntries = Array.isArray(data.registeredEntries)
    ? data.registeredEntries.filter(Boolean)
    : [];

  if (!registeredEntries.length) {
    return [
      "📅 캘린더 등록 완료",
      "",
      `총 공지 ${total}건을 분석했으나,`,
      "캘린더에 등록할 학사 관련 주요 일정이 없습니다."
    ].join("\n");
  }

  return [
    "📅 학사 일정 캘린더 등록 완료",
    "",
    `${registeredEntries.length}개의 학사와 관련된 주요 일정을 구글 캘린더에 등록했습니다.`,
    "",
    ...registeredEntries.map((entry) => `${entry.summary} (${entry.date})`),
    "",
    `총 공지 ${total}건 중 중요 ${important}건 분석 완료`
  ].join("\n");
}

async function openSubjectNoticePage(page, subject) {
  try {
    await openSubjectLectureRoom(page, subject);
  } catch (error) {
    await captureNavigationFailure(page, {
      stage: "subject_entry",
      subjectId: subject?.id,
      subjectName: subject?.name,
      error,
      attemptNo: null
    });
    throw error;
  }

  let assessment = await assessSubjectRoomEntry(page);
  if (!assessment.ok) {
    const error = new Error(`Subject room assessment failed before notice entry: ${assessment.reason || "unknown"}`);
    await captureNavigationFailure(page, {
      stage: "subject_entry",
      subjectId: subject?.id,
      subjectName: subject?.name,
      error,
      attemptNo: 0
    });
    throw error;
  }

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const noticeMenu = page.locator(selectors.notice.notice_menu).first();
    const menuVisible = (await noticeMenu.count().catch(() => 0)) > 0 && await noticeMenu.isVisible().catch(() => false);

    if (menuVisible) {
      try {
        await noticeMenu.click();
        await page.waitForLoadState("domcontentloaded").catch(() => {});
        await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
        await page.waitForFunction((selector) => {
          return Array.from(document.querySelectorAll(selector)).some((element) => {
            const htmlElement = element;
            return Boolean(htmlElement && htmlElement.offsetParent !== null);
          });
        }, selectors.notice.notice_row, { timeout: 30000 });
        return;
      } catch (error) {
        await captureNavigationFailure(page, {
          stage: "notice_menu",
          subjectId: subject?.id,
          subjectName: subject?.name,
          error,
          attemptNo: attempt
        });
      }
    } else {
      await captureNavigationFailure(page, {
        stage: "notice_menu",
        subjectId: subject?.id,
        subjectName: subject?.name,
        error: new Error("Notice menu selector not visible"),
        attemptNo: attempt
      });
    }

    if (attempt >= 2) {
      break;
    }

    try {
      await openSubjectLectureRoom(page, subject);
    } catch (error) {
      await captureNavigationFailure(page, {
        stage: "subject_entry",
        subjectId: subject?.id,
        subjectName: subject?.name,
        error,
        attemptNo: attempt
      });
    }

    assessment = await assessSubjectRoomEntry(page);
    if (!assessment.ok) {
      await captureNavigationFailure(page, {
        stage: "subject_entry",
        subjectId: subject?.id,
        subjectName: subject?.name,
        error: new Error(`Subject room reassessment failed before notice retry: ${assessment.reason || "unknown"}`),
        attemptNo: attempt
      });
    }
  }

  try {
    await page.goto("https://lms.kcu.ac/atnlcSubj/subjNtbd/list", {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
    await page.waitForFunction((selector) => {
      return Array.from(document.querySelectorAll(selector)).some((element) => {
        const htmlElement = element;
        return Boolean(htmlElement && htmlElement.offsetParent !== null);
      });
    }, selectors.notice.notice_row, { timeout: 30000 });
    return;
  } catch (error) {
    await captureNavigationFailure(page, {
      stage: "notice_menu",
      subjectId: subject?.id,
      subjectName: subject?.name,
      error,
      attemptNo: 3
    });
    throw error;
  }
}

async function collectNoticeSummaries(page) {
  const rowCount = await page.locator(selectors.notice.notice_row).count();
  const notices = [];
  for (let index = 0; index < rowCount; index += 1) {
    const row = page.locator(selectors.notice.notice_row).nth(index);
    const titleCell = row.locator(selectors.notice.notice_title_cell).first();
    const titleLink = row.locator(selectors.notice.notice_title_link).first();
    const hasTitleCell = (await titleCell.count().catch(() => 0)) > 0;
    const hasTitleLink = (await titleLink.count().catch(() => 0)) > 0;
    if (!hasTitleCell || !hasTitleLink) {
      continue;
    }
    const attachmentButton = row.locator(selectors.notice.notice_attachment_button).first();
    const hasAttachment = (await attachmentButton.count().catch(() => 0)) > 0;
    const attachmentHint = hasAttachment
      ? await attachmentButton.innerText().catch(() => "첨부파일 다운로드")
      : await row.locator(selectors.notice.notice_attachment_cell).first().innerText().catch(() => "");
    notices.push({
      rowIndex: index,
      notice_id: await titleCell.getAttribute("data-ntc-seq"),
      title: (await titleLink.innerText()).replace(/\s+/g, " ").trim(),
      date: normalizeDate(await row.locator(selectors.notice.notice_date).first().innerText().catch(() => "")),
      attachment_hint: String(attachmentHint || "").replace(/\s+/g, " ").trim(),
      has_attachment: hasAttachment
    });
  }
  return notices;
}

async function collectNoticeAttachmentsFromListRow(page, summary, notice, options = {}) {
  if (!summary?.has_attachment) {
    return [];
  }

  const row = page.locator(selectors.notice.notice_row).nth(summary.rowIndex);
  const buttonLocator = row.locator(selectors.notice.notice_attachment_button);
  const buttonCount = await buttonLocator.count().catch(() => 0);
  if (!buttonCount) {
    return [];
  }

  const directories = await noticeAttachmentPipeline.ensureNoticeDirectories(notice);
  const attachments = [];
  const maxAttachments = parsePositiveInteger(options.maxAttachments, 0);
  const targetCount = maxAttachments > 0 ? Math.min(buttonCount, maxAttachments) : buttonCount;

  for (let index = 0; index < targetCount; index += 1) {
    const button = buttonLocator.nth(index);
    const buttonText = (await button.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    const fileId = await button.getAttribute("data-file-id").catch(() => null);

    try {
      const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
      await button.click({ force: true });
      const download = await downloadPromise;
      const suggestedName = String(download.suggestedFilename() || deriveAttachmentName(buttonText, buttonText, index)).trim();
      const savedName = buildStoredAttachmentName(suggestedName, index);
      const absolutePath = path.join(directories.originalDir, savedName);
      await download.saveAs(absolutePath);
      const stats = await fs.stat(absolutePath).catch(() => null);
      attachments.push({
        attachment_id: null,
        index,
        original_name: suggestedName,
        saved_name: savedName,
        source_url: fileId,
        local_path: noticeAttachmentPipeline.toRelativeProjectPath(absolutePath),
        mime_type: null,
        size_bytes: stats?.size || null,
        download: {
          status: "downloaded",
          downloaded_at: new Date().toISOString(),
          error: null
        }
      });
    } catch (error) {
      attachments.push({
        attachment_id: null,
        index,
        original_name: deriveAttachmentName(buttonText, buttonText, index),
        saved_name: null,
        source_url: fileId,
        local_path: null,
        mime_type: null,
        size_bytes: null,
        download: {
          status: "failed",
          downloaded_at: null,
          error: error.message
        }
      });
    }
  }

  return attachments;
}

async function collectNoticeAttachments(page, notice, options = {}) {
  const rowLocator = page.locator(selectors.notice.detail_attachment_rows);
  const rowCount = await rowLocator.count().catch(() => 0);
  if (!rowCount) {
    return [];
  }

  const directories = await noticeAttachmentPipeline.ensureNoticeDirectories(notice);
  const attachments = [];
  const maxAttachments = parsePositiveInteger(options.maxAttachments, 0);
  const targets = [];

  for (let index = 0; index < rowCount; index += 1) {
    const row = rowLocator.nth(index);
    const rowText = (await row.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    const linkLocator = row.locator(selectors.notice.detail_attachment_link);
    const buttonLocator = row.locator(selectors.notice.detail_attachment_button);
    const linkCount = await linkLocator.count().catch(() => 0);
    const buttonCount = await buttonLocator.count().catch(() => 0);

    for (let linkIndex = 0; linkIndex < linkCount; linkIndex += 1) {
      targets.push({
        rowText,
        target: linkLocator.nth(linkIndex),
        sourceType: "link"
      });
    }

    for (let buttonIndex = 0; buttonIndex < buttonCount; buttonIndex += 1) {
      targets.push({
        rowText,
        target: buttonLocator.nth(buttonIndex),
        sourceType: "button"
      });
    }
  }

  let attachmentIndex = 0;
  for (const { rowText, target, sourceType } of targets) {
    const clickText = (await target.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (isPreviewControlText(clickText)) {
      continue;
    }
    if (maxAttachments > 0 && attachmentIndex >= maxAttachments) {
      break;
    }
    const sourceRef = sourceType === "link"
      ? await target.getAttribute("href").catch(() => null)
      : await target.getAttribute("data-file-id").catch(() => null);

    const rawName = deriveAttachmentName(rowText, clickText, attachmentIndex);

    try {
      const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
      await target.click({ force: true });
      const download = await downloadPromise;
      const suggestedName = String(download.suggestedFilename() || rawName || `attachment-${attachmentIndex + 1}`).trim();
      const savedName = buildStoredAttachmentName(suggestedName, attachmentIndex);
      const absolutePath = path.join(directories.originalDir, savedName);
      await download.saveAs(absolutePath);
      const stats = await fs.stat(absolutePath).catch(() => null);
      attachments.push({
        attachment_id: null,
        index: attachmentIndex,
        original_name: suggestedName,
        saved_name: savedName,
        source_url: sourceRef,
        local_path: noticeAttachmentPipeline.toRelativeProjectPath(absolutePath),
        mime_type: null,
        size_bytes: stats?.size || null,
        download: {
          status: "downloaded",
          downloaded_at: new Date().toISOString(),
          error: null
        }
      });
    } catch (error) {
      attachments.push({
        attachment_id: null,
        index: attachmentIndex,
        original_name: rawName || `attachment-${attachmentIndex + 1}`,
        saved_name: null,
        source_url: sourceRef,
        local_path: null,
        mime_type: null,
        size_bytes: null,
        download: {
          status: "failed",
          downloaded_at: null,
          error: error.message
        }
      });
    }
    attachmentIndex += 1;
  }

  return attachments;
}

async function collectNoticeDetail(page, summary, subjectId, subjectName, options = {}) {
  const link = page.locator(selectors.notice.notice_row).nth(summary.rowIndex).locator(selectors.notice.notice_title_link).first();
  await link.click();
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await page.waitForTimeout(settings.browser.wait_after_navigation_ms);

  const title = await page.locator(selectors.notice.detail_title).first().innerText().catch(() => "");
  const lines = await page.locator(selectors.notice.detail_meta_cells).allInnerTexts().catch(() => []);
  const meta = extractNoticeDetailMetadata(lines);
  const content = (await page.locator(selectors.notice.detail_content).first().innerText().catch(() => "")).replace(/\s+\n/g, "\n").trim();
  const url = page.url();
  const notice = {
    subject_id: subjectId,
    subject_name: subjectName,
    notice_id: String(lines.find((line) => /게시글 번호/.test(line)) || "").replace(/[^0-9]/g, "") || summary.notice_id || null,
    title: title.replace(/\s+/g, " ").trim() || summary.title,
    date: meta.date || summary.date,
    author: meta.author,
    content,
    url
  };
  notice.notice_key = noticeAttachmentPipeline.buildNoticeKey(notice);
  notice.attachments = await collectNoticeAttachments(page, notice, options);
  notice.attachment_count = notice.attachments.length;

  const listButton = page.locator(selectors.notice.detail_list_button).first();
  if (await listButton.count().catch(() => 0)) {
    await listButton.click().catch(() => {});
    await page.waitForLoadState("domcontentloaded").catch(() => {});
  } else {
    await page.goBack({ waitUntil: "domcontentloaded" }).catch(async () => {
      await page.goto("https://lms.kcu.ac/atnlcSubj/subjNtbd/list", {
        waitUntil: "domcontentloaded",
        timeout: 60000
      });
    });
  }
  await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
  await page.locator(selectors.notice.notice_row).first().waitFor({ state: "visible", timeout: 30000 });

  return notice;
}

async function collectNewNoticesForSubject(page, subject, historyMap, options = {}) {
  await openSubjectNoticePage(page, subject);
  const summaries = await collectNoticeSummaries(page);
  const newNotices = [];
  const noticeIdFilter = options.noticeId ? String(options.noticeId) : null;
  const requireAttachments = options.requireAttachments === true;
  const maxNotices = parsePositiveInteger(options.maxNotices, 0);
  const ignoreHistory = options.ignoreHistory === true;

  for (const summary of summaries) {
    if (noticeIdFilter && String(summary.notice_id) !== noticeIdFilter) {
      continue;
    }
    const key = historyKey(subject.id, summary.notice_id);
    if (!ignoreHistory && historyMap.has(key)) {
      continue;
    }
    const detail = await collectNoticeDetail(page, summary, subject.id, subject.name, options);
    detail.notice_id = detail.notice_id || summary.notice_id || `${subject.id}-${summary.date}-${summary.title}`;
    detail.date = detail.date || summary.date;
    if (!detail.title) {
      detail.title = summary.title;
    }
    if ((!Array.isArray(detail.attachments) || detail.attachments.length === 0) && summary.has_attachment) {
      detail.attachments = await collectNoticeAttachmentsFromListRow(page, summary, detail, options);
      detail.attachment_count = detail.attachments.length;
    }
    if (requireAttachments && (!Array.isArray(detail.attachments) || detail.attachments.length === 0)) {
      continue;
    }
    newNotices.push(detail);
    if (maxNotices > 0 && newNotices.length >= maxNotices) {
      break;
    }
  }

  return newNotices;
}

async function writeLatestNoticeSummary(summary) {
  await fs.mkdir(reportsDir, { recursive: true });
  await fs.writeFile(latestNoticeSummaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
}

async function sendNoticeTelegram(notice, processedNotice, notionUrl, calendarStatus, options = {}) {
  const attachmentLines = noticeAttachmentPipeline.buildTelegramAttachmentLines(processedNotice);
  if (processedNotice.importance === "important") {
    const lines = [
      `🚨 [${notice.subject_name}] 중요 공지!`,
      `📋 ${processedNotice.summaryTitle}`,
      `카테고리: ${processedNotice.category}`,
      `필요 조치: ${processedNotice.requiredActionSummary || "없음"}`,
      calendarStatus === "created" || calendarStatus === "duplicate"
        ? "📅 캘린더 자동 등록 완료"
        : "📅 캘린더 등록 대상 일정이 없습니다.",
      ...attachmentLines,
      `🔗 Notion: ${notionUrl}`
    ];
    await telegram.send(lines.join("\n"), options);
    return;
  }

  await telegram.send([
    `📢 [${notice.subject_name}] 새 공지 1건`,
    `📋 ${processedNotice.summaryTitle}`,
    ...attachmentLines,
    `🔗 Notion: ${notionUrl}`
  ].join("\n"), options);
}

async function runNoticeCollection(options = {}) {
  const weekNo = await stateManager.getCurrentWeek(options.weekNo);
  const dryRun = options.dryRun === true;
  const sendTelegram = options.sendTelegram !== false;
  const allowAutoLogin = options.allowAutoLogin !== false;
  const profileKey = options.profileKey || "playback";
  const owner = options.owner || profileKey;
  const processCalendar = parseBooleanOption(options.processCalendar, true);
  const notionWrite = parseBooleanOption(options.notionWrite, true);
  const historyWrite = parseBooleanOption(options.historyWrite, true);
  const requireAttachments = parseBooleanOption(options.requireAttachments, false);
  const ignoreHistory = parseBooleanOption(options.ignoreHistory, false);
  const driveMode = String(options.driveMode || (dryRun ? "dry-run" : "upload")).trim().toLowerCase() || (dryRun ? "dry-run" : "upload");
  const maxNotices = parsePositiveInteger(options.maxNotices, 0);
  const maxAttachments = parsePositiveInteger(options.maxAttachments, 0);
  const subjectTargets = resolveSubjectTargets(options.subjectId || null);
  const noticeIdFilter = options.noticeId ? String(options.noticeId) : null;
  const cachePath = options.cachePath || null;
  const inputCachePath = options.inputCachePath || options.inputCache || null;
  const history = await loadNoticesHistory();
  const historyMap = new Map(history.processed_notices.map((notice) => [historyKey(notice.subject_id, notice.notice_id), notice]));

  if (dryRun) {
    const summary = {
      week_no: weekNo,
      items: history.processed_notices.filter((notice) => notice.importance === "important").slice(0, 5),
      notion_url: buildNoticesPageUrl()
    };
    await writeLatestNoticeSummary(summary);
    if (sendTelegram) {
      await telegram.send(`📢 ${weekNo}주차 공지사항 확인 완료\n⚙️ 공지 수집 미수행 (드라이런 모드)`, { dryRun: true });
    }
    return {
      ok: true,
      dryRun: true,
      weekNo,
      newNoticeCount: 0,
      importantCount: summary.items.length,
      noticesPageUrl: summary.notion_url,
      collected: []
    };
  }

  let session = null;

  try {
    const collected = [];
    const subjectStage = {
      target_count: inputCachePath ? 0 : subjectTargets.length,
      checked_count: 0,
      success_count: 0,
      fail_count: 0,
      skipped_count: 0
    };
    if (inputCachePath) {
      const cachedPayload = await loadCachedNoticePayload(inputCachePath);
      collected.push(...cachedPayload.notices);
    } else {
      session = await ensureAuthenticatedSession({
        acceptDownloads: true,
        allowAutoLogin,
        profileKey,
        owner
      });
      for (const subject of subjectTargets) {
        let page = session.page;
        let notices = [];
        let subjectSucceeded = false;
        try {
          notices = await collectNewNoticesForSubject(page, subject, historyMap, {
            noticeId: noticeIdFilter,
            maxNotices: maxNotices > 0 ? Math.max(maxNotices - collected.length, 0) : 0,
            maxAttachments,
            requireAttachments,
            ignoreHistory
          });
          subjectSucceeded = true;
        } catch (error) {
          if (!isClosedPageError(error)) {
            await captureNavigationFailure(page, {
              stage: "subject_entry",
              subjectId: subject?.id,
              subjectName: subject?.name,
              error,
              attemptNo: null
            });
          } else {
            await saveCookies(session.context).catch(() => {});
            await session.context.close().catch(() => {});
            session = await ensureAuthenticatedSession({
              acceptDownloads: true,
              allowAutoLogin,
              profileKey,
              owner
            });
            page = session.page;
            try {
              notices = await collectNewNoticesForSubject(page, subject, historyMap, {
                noticeId: noticeIdFilter,
                maxNotices: maxNotices > 0 ? Math.max(maxNotices - collected.length, 0) : 0,
                maxAttachments,
                requireAttachments,
                ignoreHistory
              });
              subjectSucceeded = true;
            } catch (retryError) {
              await captureNavigationFailure(page, {
                stage: "subject_entry",
                subjectId: subject?.id,
                subjectName: subject?.name,
                error: retryError,
                attemptNo: 1
              });
            }
          }
        }

        subjectStage.checked_count += 1;
        if (!subjectSucceeded) {
          subjectStage.fail_count += 1;
          subjectStage.skipped_count += 1;
          continue;
        }

        subjectStage.success_count += 1;
        collected.push(...notices);
        if (maxNotices > 0 && collected.length >= maxNotices) {
          break;
        }
      }
    }

    const processedCollected = [];
    for (const notice of collected) {
      const alreadyProcessed = Boolean(notice.markdown && notice.summaryTitle && notice.processed_at);
      const processed = alreadyProcessed ? notice : await noteGenerator.generateNoticeNote({ notice });
      const nextNotice = alreadyProcessed
        ? {
            ...notice,
            processed_at: notice.processed_at || new Date().toISOString(),
            calendar_event_id: notice.calendar_event_id || null,
            calendar_registered: notice.calendar_registered === true
          }
        : {
            ...notice,
            ...processed,
            processed_at: new Date().toISOString(),
            calendar_event_id: null,
            calendar_registered: false
          };
      try {
        const attachmentResult = await noticeAttachmentPipeline.processNoticeAttachments(nextNotice, {
          driveMode
        });
        nextNotice.attachments = attachmentResult.attachments;
        nextNotice.attachment_count = attachmentResult.attachment_count;
        nextNotice.attachment_summary = attachmentResult.attachment_summary;
        nextNotice.attachments_complete = attachmentResult.attachments_complete;
      } catch (error) {
        nextNotice.attachments = Array.isArray(nextNotice.attachments) ? nextNotice.attachments : [];
        nextNotice.attachment_count = nextNotice.attachments.length;
        nextNotice.attachment_summary = noticeAttachmentPipeline.buildNoticeAttachmentSummary(nextNotice, nextNotice.attachments);
        nextNotice.attachments_complete = false;
        nextNotice.attachment_error = error.message;
      }
      processedCollected.push(nextNotice);
    }

    const savedCachePath = cachePath
      ? await saveCachedNoticePayload(cachePath, processedCollected, {
          weekNo,
          dryRun,
          driveMode,
          processCalendar,
          notionWrite,
          sendTelegram,
          historyWrite,
          source: inputCachePath ? "input-cache" : "live-collection"
        })
      : null;

    for (const notice of processedCollected) {
      if (typeof notice.notion_uploaded !== "boolean") {
        notice.notion_uploaded = false;
      }
    }

    let allNotices = mergeProcessedNotices(history.processed_notices, processedCollected);
    if (historyWrite) {
      history.processed_notices = allNotices;
      history.last_sync = new Date().toISOString();
      await saveNoticesHistory(history);
    }

    const calendarProcessingResults = processCalendar
      ? await processNoticesForCalendar(processedCollected, { sendTelegram: false })
      : [];
    const calendarResults = calendarProcessingResults.map((entry, index) => ({
      notice_id: processedCollected[index]?.notice_id,
      subject_id: processedCollected[index]?.subject_id,
      status: entry.calendar_result?.registered
        ? "created"
        : entry.calendar_result?.duplicate_event_id
          ? "duplicate"
          : entry.is_important
            ? "skipped"
            : "not_important",
      event_id: entry.calendar_result?.event_id || entry.calendar_result?.duplicate_event_id || null,
      error: entry.calendar_result?.registered ? null : entry.calendar_result?.reason || null
    }));

    allNotices = mergeProcessedNotices(history.processed_notices, processedCollected);

    let dashboard = buildDashboardResult({ total: allNotices.length });
    if (notionWrite) {
      try {
        dashboard = await notionUploader.uploadNoticeDashboard(allNotices);
        for (const notice of processedCollected) {
          notice.notion_uploaded = true;
        }
      } catch (error) {
        await appendExternalSyncFailureLog({
          stage: "notion_upload",
          entity: "notice_dashboard",
          error: error.message,
          weekNo,
          count: processedCollected.length,
          subject_ids: [...new Set(processedCollected.map((notice) => notice.subject_id).filter(Boolean))]
        }).catch(() => {});
      }
    }

    allNotices = mergeProcessedNotices(history.processed_notices, processedCollected);

    if (historyWrite) {
      history.processed_notices = allNotices;
      history.last_sync = new Date().toISOString();
      await saveNoticesHistory(history);
    }

    const summary = {
      week_no: weekNo,
      notion_url: dashboard.pageUrl,
      newNoticeCount: processedCollected.length,
      importantCount: processedCollected.filter((notice) => notice.importance === "important").length,
      calendar_created_count: calendarResults.filter((entry) => entry.status === "created").length,
      calendar_duplicate_count: calendarResults.filter((entry) => entry.status === "duplicate").length,
      calendar_skipped_count: calendarResults.filter((entry) => entry.status === "skipped").length,
      items: processedCollected.filter((notice) => notice.importance === "important").map((notice) => ({
        subject_name: notice.subject_name,
        title: notice.summaryTitle,
        category: notice.calendar_category || notice.category,
        required_action_summary: notice.requiredActionSummary,
        attachment_count: notice.attachment_count || 0,
        attachment_drive_url: notice.attachment_summary?.representative_url || null
      }))
    };
    await writeLatestNoticeSummary(summary);

    const calendarSummary = calendarProcessingResults
      .flatMap((entry) => (entry.calendar_result?.registered_entries || []).map((registered) => ({
        summary: registered.summary,
        date: registered.date,
        category: registered.category,
        subject: entry.subject,
        notice_title: entry.notice_title
      })));

    const calendarStatusMap = new Map(calendarResults.map((entry) => [historyKey(entry.subject_id, entry.notice_id), entry.status]));
    if (sendTelegram) {
      for (const notice of processedCollected) {
        await sendNoticeTelegram(
          notice,
          notice,
          dashboard.pageUrl,
          calendarStatusMap.get(historyKey(notice.subject_id, notice.notice_id)) || "not_important",
          options
        );
      }
    }

    if (sendTelegram) {
      await telegram.send(buildCalendarRegistrationTelegramMessage({
        total: processedCollected.length,
        important: processedCollected.filter((notice) => notice.importance === "important").length,
        registeredEntries: calendarSummary
      }), options);
    }

    return {
      ok: true,
      weekNo,
      newNoticeCount: processedCollected.length,
      importantCount: processedCollected.filter((notice) => notice.importance === "important").length,
      noticesPageUrl: dashboard.pageUrl,
      calendarSummary,
      calendarResults,
      collected: processedCollected,
      cachePath: savedCachePath,
      historyWritten: historyWrite,
      driveMode,
      subjectStats: subjectStage,
      notionWritten: notionWrite,
      calendarWritten: processCalendar,
      telegramSent: sendTelegram
    };
  } finally {
    await saveCookies(session?.context).catch(() => {});
    await session?.context?.close().catch(() => {});
  }
}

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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runNoticeCollection({
    weekNo: args.week,
    dryRun: args["dry-run"] === "true",
    sendTelegram: parseBooleanOption(args["send-telegram"], true),
    allowAutoLogin: parseBooleanOption(args["allow-auto-login"], true),
    processCalendar: parseBooleanOption(args["calendar-write"], true),
    notionWrite: parseBooleanOption(args["notion-write"], true),
    historyWrite: parseBooleanOption(args["history-write"], true),
    requireAttachments: parseBooleanOption(args["require-attachments"], false),
    ignoreHistory: parseBooleanOption(args["ignore-history"], false),
    driveMode: args["drive-mode"] || undefined,
    subjectId: args.subject || args["subject-id"] || null,
    noticeId: args["notice-id"] || null,
    maxNotices: parsePositiveInteger(args["max-notices"], 0),
    maxAttachments: parsePositiveInteger(args["max-attachments"], 0),
    cachePath: args["cache-path"] || null,
    inputCachePath: args["input-cache"] || null
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  analyzeNoticeForCalendar,
  buildCalendarRegistrationTelegramMessage,
  buildCalendarEvent,
  collectNewNoticesForSubject,
  extractDateTimeFromText,
  loadNoticesHistory,
  processNoticesForCalendar,
  registerCalendarEvent,
  runNoticeCollection,
  saveNoticesHistory
};
