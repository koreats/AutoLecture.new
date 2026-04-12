const path = require("node:path");

const stateManager = require(path.join(__dirname, "..", "..", "modules", "state_manager.js"));
const profileManager = require(path.join(__dirname, "..", "..", "modules", "profile_manager.js"));
const configLoader = require(path.join(__dirname, "..", "..", "modules", "config_loader.js"));
const { sendJSON, sendError } = require(path.join(__dirname, "helpers.js"));

function toNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function roundRate(value) {
  return Math.round(value * 1000) / 1000;
}

function getCompletedKey(entry = {}) {
  const subjectKey = entry.subject_id || entry.subject_name || entry.subject || "unknown";
  const week = entry.week ?? "weekless";
  const lecture = entry.lecture_no ?? entry.lecture ?? "lectureless";
  return `${subjectKey}::${week}::${lecture}`;
}

function normalizeCompletedEntries(entries = []) {
  const byKey = new Map();

  for (const entry of entries) {
    const normalized = {
      ...entry,
      subject_id: entry.subject_id || null,
      subject_name: entry.subject_name || entry.subject || null,
      week: toNumber(entry.week),
      lecture_no: toNumber(entry.lecture_no ?? entry.lecture),
      final_percent: toNumber(entry.final_percent),
      elapsed_ms: toNumber(entry.elapsed_ms),
      completed_at: entry.completed_at || null
    };

    const key = getCompletedKey(normalized);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, normalized);
      continue;
    }

    const existingDate = existing.completed_at ? Date.parse(existing.completed_at) : 0;
    const nextDate = normalized.completed_at ? Date.parse(normalized.completed_at) : 0;
    if (nextDate >= existingDate) {
      byKey.set(key, normalized);
    }
  }

  return [...byKey.values()];
}

function createLectureSkeleton(lectureNo) {
  return {
    lecture_no: lectureNo,
    title: null,
    completed: false,
    completed_at: null,
    elapsed_ms: null,
    final_percent: null,
    final_status_text: null,
    final_time_text: null,
    completion_strategy: null
  };
}

function buildSubjectProgress(subject, completedEntries, currentWeek, lecturesPerWeek) {
  const weeks = {};
  const matchingEntries = completedEntries.filter((entry) => entry.subject_id === subject.id || entry.subject_name === subject.name);

  for (let weekNo = 1; weekNo <= currentWeek; weekNo += 1) {
    const lectures = Array.from({ length: lecturesPerWeek }, (_, index) => createLectureSkeleton(index + 1));
    for (const entry of matchingEntries) {
      if (entry.week !== weekNo || !entry.lecture_no || entry.lecture_no < 1 || entry.lecture_no > lecturesPerWeek) {
        continue;
      }
      lectures[entry.lecture_no - 1] = {
        lecture_no: entry.lecture_no,
        title: entry.lecture_title || null,
        completed: true,
        completed_at: entry.completed_at,
        elapsed_ms: entry.elapsed_ms,
        final_percent: entry.final_percent,
        final_status_text: entry.final_status_text || null,
        final_time_text: entry.final_time_text || null,
        completion_strategy: entry.completion_strategy || null
      };
    }
    const completedCount = lectures.filter((lecture) => lecture.completed).length;
    weeks[String(weekNo)] = {
      lectures,
      completed_count: completedCount,
      total: lecturesPerWeek
    };
  }

  const totalCompleted = matchingEntries.filter((entry) => entry.week && entry.week <= currentWeek).length;
  const totalExpected = currentWeek * lecturesPerWeek;
  const totalElapsedMs = matchingEntries.reduce((sum, entry) => sum + (entry.elapsed_ms || 0), 0);

  return {
    id: subject.id,
    name: subject.name,
    weeks,
    total_completed: totalCompleted,
    total_expected: totalExpected,
    completion_rate: totalExpected > 0 ? roundRate(totalCompleted / totalExpected) : 0,
    total_elapsed_ms: totalElapsedMs
  };
}

async function loadProgressData() {
  const [state, profileConfig] = await Promise.all([
    stateManager.load(),
    Promise.resolve(profileManager.getProfileConfig())
  ]);

  const currentWeek = toNumber(state.current_week ?? profileConfig.course?.current_week) || 0;
  const totalWeeks = toNumber(profileConfig.course?.total_weeks) || currentWeek;
  const lecturesPerWeek = toNumber(profileConfig.course?.lectures_per_week) || 0;
  const subjects = Array.isArray(profileConfig.subjects) ? profileConfig.subjects : [];
  const completedEntries = normalizeCompletedEntries(Array.isArray(state.completed) ? state.completed : []);
  const subjectProgress = subjects.map((subject) => buildSubjectProgress(subject, completedEntries, currentWeek, lecturesPerWeek));
  const totalCompleted = subjectProgress.reduce((sum, subject) => sum + subject.total_completed, 0);
  const totalExpected = subjectProgress.reduce((sum, subject) => sum + subject.total_expected, 0);
  const totalElapsedMs = subjectProgress.reduce((sum, subject) => sum + subject.total_elapsed_ms, 0);

  const currentWeekCompleted = subjectProgress.reduce((sum, subject) => sum + (subject.weeks[String(currentWeek)]?.completed_count || 0), 0);
  const currentWeekExpected = subjectProgress.reduce((sum, subject) => sum + (subject.weeks[String(currentWeek)]?.total || 0), 0);

  return {
    state,
    profileConfig,
    currentWeek,
    totalWeeks,
    lecturesPerWeek,
    subjects: subjectProgress,
    timeline: completedEntries.sort((left, right) => {
      const leftTime = left.completed_at ? Date.parse(left.completed_at) : 0;
      const rightTime = right.completed_at ? Date.parse(right.completed_at) : 0;
      return rightTime - leftTime;
    }),
    overall: {
      total_completed: totalCompleted,
      total_expected: totalExpected,
      completion_rate: totalExpected > 0 ? roundRate(totalCompleted / totalExpected) : 0,
      total_elapsed_ms: totalElapsedMs,
      current_week_completed: currentWeekCompleted,
      current_week_expected: currentWeekExpected,
      current_week_rate: currentWeekExpected > 0 ? roundRate(currentWeekCompleted / currentWeekExpected) : 0
    }
  };
}

async function buildSummary() {
  const progress = await loadProgressData();
  return {
    current_week: progress.currentWeek,
    status: progress.state.status,
    total_completed: progress.overall.total_completed,
    subjects_progress: progress.subjects.map((subject) => ({
      name: subject.name,
      completed: subject.total_completed,
      total: subject.total_expected
    }))
  };
}

module.exports = function registerStateRoutes(router) {
  router.get("/api/state", async (_req, res) => {
    const state = await stateManager.load();
    const { completed, ...rest } = state;
    sendJSON(res, rest);
  });

  router.get("/api/state/summary", async (_req, res) => {
    sendJSON(res, await buildSummary());
  });

  router.get("/api/progress", async (_req, res) => {
    const progress = await loadProgressData();
    sendJSON(res, {
      current_week: progress.currentWeek,
      total_weeks: progress.totalWeeks,
      lectures_per_week: progress.lecturesPerWeek,
      subjects: progress.subjects,
      overall: progress.overall
    });
  });

  router.get("/api/progress/weekly/:weekNo", async (req, res) => {
    const progress = await loadProgressData();
    const weekNo = toNumber(req.params.weekNo);
    if (!weekNo || weekNo < 1 || weekNo > progress.totalWeeks) {
      sendError(res, `invalid week: ${req.params.weekNo}`, 400, undefined, "WEEK_INVALID");
      return;
    }

    const subjects = progress.subjects.map((subject) => ({
      id: subject.id,
      name: subject.name,
      ...subject.weeks[String(weekNo)]
    }));

    sendJSON(res, {
      week: weekNo,
      subjects,
      total_completed: subjects.reduce((sum, subject) => sum + subject.completed_count, 0),
      total_expected: subjects.reduce((sum, subject) => sum + subject.total, 0)
    });
  });

  router.get("/api/progress/timeline", async (req, res) => {
    const progress = await loadProgressData();
    const requestedLimit = toNumber(req.query.limit);
    const limit = requestedLimit && requestedLimit > 0 ? Math.min(requestedLimit, 200) : 50;
    sendJSON(res, {
      timeline: progress.timeline.slice(0, limit).map((entry) => ({
        subject_name: entry.subject_name,
        week: entry.week,
        lecture_no: entry.lecture_no,
        lecture_title: entry.lecture_title || null,
        completed_at: entry.completed_at,
        elapsed_ms: entry.elapsed_ms,
        final_percent: entry.final_percent,
        final_status_text: entry.final_status_text || null,
        final_time_text: entry.final_time_text || null
      })),
      total: progress.timeline.length
    });
  });

  router.get("/api/progress/:subjectId", async (req, res) => {
    const progress = await loadProgressData();
    const subject = progress.subjects.find((item) => item.id === req.params.subjectId);
    if (!subject) {
      sendError(res, `subject not found: ${req.params.subjectId}`, 404, undefined, "SUBJECT_NOT_FOUND");
      return;
    }
    sendJSON(res, subject);
  });
};

module.exports.buildSummary = buildSummary;
module.exports.loadProgressData = loadProgressData;
