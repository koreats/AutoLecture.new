const fs = require("fs/promises");
const path = require("path");

const settings = require(path.join(__dirname, "config_loader.js"));
const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const { openSubjectLectureRoom } = require(path.join(__dirname, "..", "scripts", "play_lectures.js"));
const { resolveDataDir, resolveDataFile } = require(path.join(__dirname, "profile_manager.js"));

const scheduleDir = resolveDataDir("schedule");
const fullSchedulePath = resolveDataFile("schedule/full_schedule.json");
const syllabusPath = "/atnlcSubj/atnlcApe/list";
const koreaOffset = "+09:00";

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function parseArgsStyleTime(periodText, academicYear) {
  const normalized = normalizeText(periodText)
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\s*~\s*/g, " ~ ");

  const [openText = "", closeText = ""] = normalized.split(" ~ ").map((value) => value.trim());
  return {
    openDate: parseMonthDayTime(openText, academicYear),
    closeDate: parseMonthDayTime(closeText, academicYear)
  };
}

function parseMonthDayTime(value, academicYear) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return null;
  }

  const match = normalized.match(/(\d{2})-(\d{2})\s*(?:\((AM|PM)\s*(\d{1,2}):(\d{2})\)|(오전|오후)\s*(\d{1,2}):(\d{2}))/i);
  if (!match) {
    return null;
  }

  const month = Number(match[1]);
  const day = Number(match[2]);
  const meridiem = String(match[3] || match[6] || "").toUpperCase();
  const hourRaw = Number(match[4] || match[7] || "0");
  const minute = Number(match[5] || match[8] || "0");

  if (!month || !day || Number.isNaN(hourRaw) || Number.isNaN(minute)) {
    return null;
  }

  let hour = hourRaw;
  if (meridiem === "PM" || meridiem === "오후") {
    hour = hourRaw === 12 ? 12 : hourRaw + 12;
  } else if (meridiem === "AM" || meridiem === "오전") {
    hour = hourRaw === 12 ? 0 : hourRaw;
  }

  const year = Number(academicYear || new Date().getFullYear());
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00${koreaOffset}`;
}

function isLectureCompleted(lecture) {
  const raw = normalizeText(lecture.status_raw || lecture.attendance_status_raw);
  return /학습완료|출석/.test(raw) && !/학습전|미수강|강의 시작전|준비중/.test(raw);
}

function deriveWeekStatus(week) {
  const lectures = Array.isArray(week.lectures) ? week.lectures : [];
  if (!lectures.length) {
    return "unknown";
  }
  if (lectures.every((lecture) => isLectureCompleted(lecture))) {
    return "completed";
  }
  if (lectures.some((lecture) => isLectureCompleted(lecture))) {
    return "in_progress";
  }
  return "pending";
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

async function openSubjectSyllabusPage(page, subject) {
  await openSubjectLectureRoom(page, subject);

  if (page.url().includes(syllabusPath)) {
    await page.locator(selectors.syllabus.lecture_table).first().waitFor({ state: "visible", timeout: 30000 });
    return;
  }

  const menu = await findFirstVisible(page.locator(selectors.syllabus.menu_tab));
  if (!menu) {
    throw new Error(`Syllabus menu was not visible for ${subject.name}`);
  }

  await Promise.allSettled([
    page.waitForURL((url) => url.toString().includes(syllabusPath), { timeout: 30000 }),
    menu.click({ force: true })
  ]);

  await page.locator(selectors.syllabus.lecture_table).first().waitFor({ state: "visible", timeout: 30000 });
  await page.waitForTimeout(settings.browser.wait_after_navigation_ms || 1000);
}

async function fetchWeekSchedule(page, subject) {
  await openSubjectSyllabusPage(page, subject);

  const raw = await page.evaluate(({ rowSelector }) => {
    const rows = Array.from(document.querySelectorAll(rowSelector));
    const weeks = [];
    let currentWeek = null;

    for (const row of rows) {
      if (row.classList.contains("mAccordion")) {
        continue;
      }

      const weekNo = String(row.getAttribute("data-week-no") || row.getAttribute("data-week") || "").trim();
      if (!weekNo) {
        continue;
      }

      if (row.classList.contains("weekAll")) {
        const cells = Array.from(row.querySelectorAll("td"));
        const weekLabel = (cells[0]?.textContent || "").replace(/\s+/g, " ").trim();
        const periodText = (cells[1]?.textContent || "").replace(/\s+/g, " ").trim();
        const weekTitle = (row.querySelector("td.tdTit")?.textContent || "").replace(/\s+/g, " ").trim();
        const attendanceStatus = (row.querySelector("td.tdAttend")?.textContent || "").replace(/\s+/g, " ").trim();
        currentWeek = {
          academic_year: String(row.getAttribute("data-shyr") || "").trim(),
          week_no: Number(weekNo),
          week_label: weekLabel,
          period_text: periodText,
          week_title: weekTitle,
          attendance_status_raw: attendanceStatus,
          lectures: []
        };
        weeks.push(currentWeek);
      }

      if (!currentWeek) {
        continue;
      }

      const lectureNo = Number(row.getAttribute("data-lect-no") || "0");
      if (!lectureNo) {
        continue;
      }

      const statusRaw = (row.querySelector("td.txtL")?.textContent || "").replace(/\s+/g, " ").trim();
      const progressValue = (row.querySelector(".inPercent strong")?.textContent || "").replace(/\s+/g, " ").trim();
      const mp3Button = row.querySelector("button.btnDwnld[data-media-type='mp3']");

      currentWeek.lectures.push({
        lecture_no: lectureNo,
        title: `${lectureNo}강`,
        status_raw: statusRaw,
        progress_percent: progressValue ? Number(progressValue) : null,
        has_mp3: Boolean(mp3Button),
        status: /학습완료/.test(statusRaw) ? "completed" : /학습전|강의 시작전|준비중/.test(statusRaw) ? "pending" : progressValue ? "in_progress" : "pending"
      });
    }

    return weeks;
  }, {
    rowSelector: selectors.syllabus.lecture_row
  });

  const weeks = raw
    .filter((week) => Number(week.week_no) > 0 && Number(week.week_no) <= Number(settings.course.total_weeks || 14))
    .map((week) => {
      const { openDate, closeDate } = parseArgsStyleTime(week.period_text, week.academic_year);
      return {
        week_no: Number(week.week_no),
        open_date: openDate,
        close_date: closeDate,
        week_title: normalizeText(week.week_title),
        attendance_status_raw: normalizeText(week.attendance_status_raw),
        raw_period_text: normalizeText(week.period_text),
        status: "pending",
        lectures: (week.lectures || []).map((lecture) => ({
          lecture_no: Number(lecture.lecture_no),
          title: normalizeText(lecture.title),
          status_raw: normalizeText(lecture.status_raw),
          progress_percent: typeof lecture.progress_percent === "number" && !Number.isNaN(lecture.progress_percent) ? lecture.progress_percent : null,
          has_mp3: lecture.has_mp3 === true,
          status: lecture.status
        }))
      };
    })
    .sort((left, right) => left.week_no - right.week_no)
    .map((week) => ({
      ...week,
      status: deriveWeekStatus(week)
    }));

  return {
    subject_id: subject.id,
    name: subject.name,
    weeks
  };
}

function selectDetectedWeek(weeks, now = new Date()) {
  const openWeeks = weeks.filter((week) => {
    if (!week.open_date) {
      return false;
    }
    const openAt = new Date(week.open_date);
    const closeAt = week.close_date ? new Date(week.close_date) : null;
    return openAt <= now && (!closeAt || now <= closeAt);
  });

  const incompleteOpenWeeks = openWeeks.filter((week) => week.status !== "completed");
  if (incompleteOpenWeeks.length) {
    return incompleteOpenWeeks.sort((left, right) => left.week_no - right.week_no)[0];
  }

  if (openWeeks.length) {
    return openWeeks.sort((left, right) => left.week_no - right.week_no).pop();
  }

  const upcomingWeeks = weeks.filter((week) => week.open_date).sort((left, right) => new Date(left.open_date) - new Date(right.open_date));
  return upcomingWeeks[0] || null;
}

function normalizeCachedSubjectSchedules(payload) {
  const configuredSubjects = Array.isArray(settings.subjects) ? settings.subjects : [];
  const configuredMatches = configuredSubjects
    .map((subject) => ({
      subject_id: subject.id,
      name: payload?.subjects?.[subject.id]?.name || subject.name,
      weeks: Array.isArray(payload?.subjects?.[subject.id]?.weeks) ? payload.subjects[subject.id].weeks : []
    }))
    .filter((subject) => subject.weeks.length > 0);

  if (configuredMatches.length > 0) {
    return configuredMatches;
  }

  return Object.entries(payload?.subjects || {})
    .map(([subjectId, subject]) => ({
      subject_id: subjectId,
      name: subject?.name || subjectId,
      weeks: Array.isArray(subject?.weeks) ? subject.weeks : []
    }))
    .filter((subject) => subject.weeks.length > 0);
}

async function detectCurrentWeekFromFullSchedule(now = new Date()) {
  const payload = JSON.parse(await fs.readFile(fullSchedulePath, "utf8"));
  const subjects = normalizeCachedSubjectSchedules(payload);
  for (const subject of subjects) {
    const detectedWeek = selectDetectedWeek(subject.weeks, now);
    if (detectedWeek && Number(detectedWeek.week_no) > 0) {
      return {
        weekNo: Number(detectedWeek.week_no),
        openDate: detectedWeek.open_date || null,
        closeDate: detectedWeek.close_date || null,
        sourceSubject: subject.name,
        collectedAt: payload?.collected_at || null
      };
    }
  }

  throw new Error(`Unable to detect current week from cached schedule: ${fullSchedulePath}`);
}

async function detectCurrentWeek(page) {
  const referenceSubject = settings.subjects?.[0];
  if (!referenceSubject) {
    throw new Error("No subjects configured for week detection");
  }

  const schedule = await fetchWeekSchedule(page, referenceSubject);
  const detectedWeek = selectDetectedWeek(schedule.weeks);
  if (!detectedWeek) {
    throw new Error(`Unable to detect current week from ${referenceSubject.name}`);
  }

  return {
    weekNo: detectedWeek.week_no,
    openDate: detectedWeek.open_date,
    closeDate: detectedWeek.close_date,
    sourceSubject: schedule.name,
    schedule
  };
}

async function collectFullSchedule(page) {
  const subjects = {};
  for (const subject of settings.subjects || []) {
    const schedule = await fetchWeekSchedule(page, subject);
    subjects[subject.id] = {
      name: schedule.name,
      weeks: schedule.weeks.map((week) => ({
        week_no: week.week_no,
        open_date: week.open_date,
        close_date: week.close_date,
        week_title: week.week_title,
        status: week.status,
        lectures: week.lectures.map((lecture) => ({
          lecture_no: lecture.lecture_no,
          title: lecture.title,
          status: lecture.status,
          status_raw: lecture.status_raw,
          progress_percent: lecture.progress_percent
        }))
      }))
    };
  }

  const payload = {
    collected_at: new Date().toISOString(),
    subjects
  };

  await fs.mkdir(scheduleDir, { recursive: true });
  await fs.writeFile(fullSchedulePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return payload;
}

module.exports = {
  collectFullSchedule,
  detectCurrentWeek,
  detectCurrentWeekFromFullSchedule,
  fetchWeekSchedule,
  fullSchedulePath
};
