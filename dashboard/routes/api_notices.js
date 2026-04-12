const path = require("node:path");
const fs = require("node:fs/promises");

const profileManager = require(path.join(__dirname, "..", "..", "modules", "profile_manager.js"));
const { sendJSON, sendError } = require(path.join(__dirname, "helpers.js"));

const noticeCache = {
  history: { filePath: null, mtimeMs: null, items: null, loadingPromise: null },
  summary: { filePath: null, mtimeMs: null, payload: null, loadingPromise: null }
};

async function readCachedJson(cacheSlot, filePath, itemKey = null) {
  let stats;
  let resolvedPath = filePath;
  try {
    resolvedPath = await fs.realpath(filePath).catch(() => filePath);
    stats = await fs.stat(resolvedPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      if (itemKey) {
        cacheSlot.items = [];
      } else {
        cacheSlot.payload = null;
      }
      cacheSlot.mtimeMs = null;
      cacheSlot.filePath = filePath;
      cacheSlot.resolvedPath = resolvedPath;
      cacheSlot.size = null;
      return itemKey ? [] : null;
    }
    throw error;
  }

  if (cacheSlot.filePath === filePath && cacheSlot.resolvedPath === resolvedPath && cacheSlot.mtimeMs === stats.mtimeMs && cacheSlot.size === stats.size) {
    return itemKey ? cacheSlot.items : cacheSlot.payload;
  }

  if ((itemKey ? cacheSlot.items : cacheSlot.payload) == null && cacheSlot.loadingPromise) {
    const error = new Error("resource is still loading");
    error.statusCode = 503;
    error.code = "RESOURCE_LOADING";
    throw error;
  }

  cacheSlot.loadingPromise = (async () => JSON.parse(await fs.readFile(resolvedPath, "utf8")))();
  let payload;
  try {
    payload = await cacheSlot.loadingPromise;
  } finally {
    cacheSlot.loadingPromise = null;
  }
  cacheSlot.filePath = filePath;
  cacheSlot.resolvedPath = resolvedPath;
  cacheSlot.mtimeMs = stats.mtimeMs;
  cacheSlot.size = stats.size;
  if (itemKey) {
    cacheSlot.items = Array.isArray(payload?.[itemKey]) ? payload[itemKey] : Array.isArray(payload) ? payload : [];
    return cacheSlot.items;
  }
  cacheSlot.payload = payload;
  return payload;
}

function normalizeImportance(value) {
  const normalized = String(value || "").toLowerCase();
  if (["important", "high"].includes(normalized)) {
    return "high";
  }
  if (["medium", "normal"].includes(normalized)) {
    return "medium";
  }
  return "low";
}

function normalizeType(notice) {
  const candidate = String(notice.calendar_category || notice.category || "").toLowerCase();
  if (candidate.includes("exam") || candidate.includes("시험")) {
    return "exam";
  }
  if (candidate.includes("assignment") || candidate.includes("과제")) {
    return "assignment";
  }
  if (candidate.includes("participation") || candidate.includes("참여")) {
    return "participation";
  }
  return "general";
}

function buildNoticeId(notice, index) {
  return notice.notice_key || `${notice.subject_id || "unknown"}-${notice.notice_id || index}`;
}

function toNoticeListItem(notice, index) {
  return {
    id: buildNoticeId(notice, index),
    subject: notice.subject_name || notice.subject_id || "미상",
    title: notice.title,
    date: notice.date || null,
    author: notice.author || null,
    importance: normalizeImportance(notice.importance || notice.urgency),
    type: normalizeType(notice),
    summary: notice.overview || notice.smartAlert || notice.summaryTitle || null,
    has_attachment: Boolean(notice.attachment_count || notice.attachments?.length || notice.attachment_summary?.total)
  };
}

async function loadNotices() {
  const filePath = profileManager.resolveSettingsPath("data/notices_history.json");
  return readCachedJson(noticeCache.history, filePath, "processed_notices");
}

async function loadNoticeSummary() {
  const filePath = profileManager.resolveSettingsPath("data/reports/latest_notice_summary.json");
  return readCachedJson(noticeCache.summary, filePath, null);
}

module.exports = function registerNoticeRoutes(router) {
  router.get("/api/notices/summary", async (_req, res) => {
    const payload = await loadNoticeSummary();
    const items = Array.isArray(payload?.items) ? payload.items : [];
    const typedItems = items.map((notice, index) => ({ ...toNoticeListItem(notice, index), raw: notice }));

    sendJSON(res, {
      week: payload?.week_no || null,
      exam_notices: typedItems.filter((notice) => notice.type === "exam").map(({ raw, ...notice }) => notice),
      assignment_notices: typedItems.filter((notice) => notice.type === "assignment").map(({ raw, ...notice }) => notice),
      participation_notices: typedItems.filter((notice) => notice.type === "participation").map(({ raw, ...notice }) => notice),
      general_notices: typedItems.filter((notice) => notice.type === "general").map(({ raw, ...notice }) => notice),
      total: typedItems.length,
      high_importance_count: typedItems.filter((notice) => notice.importance === "high").length
    });
  });

  router.get("/api/notices/:id", async (req, res) => {
    const notices = await loadNotices();
    const index = notices.findIndex((notice, itemIndex) => buildNoticeId(notice, itemIndex) === req.params.id);
    if (index === -1) {
      sendError(res, `notice not found: ${req.params.id}`, 404, undefined, "NOTICE_NOT_FOUND");
      return;
    }
    sendJSON(res, { id: req.params.id, ...notices[index] });
  });

  router.get("/api/notices", async (req, res) => {
    const notices = await loadNotices();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const subjectFilter = String(req.query.subject || "").trim();
    const importanceFilter = String(req.query.importance || "").trim().toLowerCase();
    const typeFilter = String(req.query.type || "").trim().toLowerCase();
    const search = String(req.query.search || "").trim().toLowerCase();

    const filtered = notices
      .map((notice, index) => toNoticeListItem(notice, index))
      .filter((notice) => !subjectFilter || notice.subject === subjectFilter)
      .filter((notice) => !importanceFilter || notice.importance === importanceFilter)
      .filter((notice) => !typeFilter || notice.type === typeFilter)
      .filter((notice) => {
        if (!search) {
          return true;
        }
        return [notice.subject, notice.title, notice.summary].join(" ").toLowerCase().includes(search);
      });

    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const paged = filtered.slice((page - 1) * limit, page * limit);

    sendJSON(res, {
      notices: paged,
      pagination: {
        page,
        limit,
        total,
        total_pages: totalPages
      }
    });
  });
};
