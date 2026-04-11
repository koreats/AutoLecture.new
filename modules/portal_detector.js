const path = require("path");

const settings = require(path.join(__dirname, "config_loader.js"));
const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const weekDetector = require(path.join(__dirname, "week_detector.js"));

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function extractFirstMatch(text, patterns) {
  const normalized = normalizeText(text);
  for (const pattern of patterns) {
    const match = normalized.match(pattern);
    if (match?.[1]) {
      return normalizeText(match[1]);
    }
  }
  return null;
}

async function countLocator(locator) {
  return locator?.count ? locator.count().catch(() => 0) : 0;
}

async function firstVisibleText(page, selectorCandidates = []) {
  for (const selector of selectorCandidates.filter(Boolean)) {
    const locator = page.locator(selector).first();
    if (await countLocator(locator) === 0) {
      continue;
    }
    const visible = await locator.isVisible().catch(() => true);
    if (!visible) {
      continue;
    }
    const text = normalizeText(await locator.textContent().catch(() => ""));
    if (text) {
      return text;
    }
  }
  return null;
}

async function collectVisibleTexts(page, selectorCandidates = []) {
  const results = [];
  for (const selector of selectorCandidates.filter(Boolean)) {
    const locator = page.locator(selector);
    const count = await countLocator(locator);
    for (let index = 0; index < count; index += 1) {
      const entry = locator.nth(index);
      const visible = await entry.isVisible().catch(() => true);
      if (!visible) {
        continue;
      }
      const text = normalizeText(await entry.textContent().catch(() => ""));
      if (text) {
        results.push(text);
      }
    }
    if (results.length > 0) {
      return results;
    }
  }
  return results;
}

function buildPortalUserFallbackSelectors() {
  const portal = selectors.portal || {};
  const portalHome = selectors.portal_home || {};
  const container = portal.user_info?.container || portalHome.user_info || "#appListArea .user_layer .top_inner";
  return {
    container,
    name: [portal.user_info?.name, `${container} strong`, `${container} .name`, `${container} .user_name`],
    studentId: [portal.user_info?.student_id, `${container} .student_id`, `${container} .user_no`],
    department: [portal.user_info?.department, `${container} .department`, `${container} .dept`, `${container} .major`],
    grade: [portal.user_info?.grade, `${container} .grade`, `${container} .year`]
  };
}

async function detectUserInfo(page) {
  try {
    if (!page) {
      return null;
    }

    const selectorSet = buildPortalUserFallbackSelectors();
    const containerTexts = await collectVisibleTexts(page, [selectorSet.container]);
    const combinedText = containerTexts.join(" ");

    const studentId = await firstVisibleText(page, selectorSet.studentId)
      || extractFirstMatch(combinedText, [/(?:학번|student\s*id)\s*[:：]?\s*(\d{6,})/i, /(\d{6,})/]);
    const name = await firstVisibleText(page, selectorSet.name)
      || extractFirstMatch(combinedText, [/(?:이름|성명|name)\s*[:：]?\s*([가-힣A-Za-z\s]{2,20})/i]);
    const department = await firstVisibleText(page, selectorSet.department)
      || extractFirstMatch(combinedText, [/(?:학과|전공|department)\s*[:：]?\s*([가-힣A-Za-z0-9\s]{2,40})/i]);
    const grade = await firstVisibleText(page, selectorSet.grade)
      || extractFirstMatch(combinedText, [/(?:학년|grade)\s*[:：]?\s*([0-9]{1,2})/i]);

    if (!studentId && !name && !department && !grade) {
      return null;
    }

    return {
      studentId: studentId || null,
      name: name || null,
      department: department || null,
      grade: grade || null
    };
  } catch {
    return null;
  }
}

function buildDashboardSelectors() {
  const dashboard = selectors.lms?.dashboard || {};
  const lms = selectors.lms || {};
  return {
    subjectCards: dashboard.subject_cards || lms.subject_list || ".contBox[data-cose-cd]",
    subjectName: dashboard.subject_name || ".lectureBox strong",
    subjectId: dashboard.subject_id || "",
    status: dashboard.subject_status || ".attndnce p",
    termDisplay: dashboard.term_display || "",
    weekIndicator: dashboard.week_indicator || ".lectureDetails strong"
  };
}

async function detectEnrolledSubjects(page) {
  try {
    if (!page) {
      return null;
    }

    const dashboard = buildDashboardSelectors();
    const cards = page.locator(dashboard.subjectCards);
    const count = await countLocator(cards);
    if (!count) {
      return null;
    }

    const subjects = [];
    for (let index = 0; index < count; index += 1) {
      const card = cards.nth(index);
      const visible = await card.isVisible().catch(() => true);
      if (!visible) {
        continue;
      }
      const name = normalizeText(await card.locator(dashboard.subjectName).first().textContent().catch(() => ""));
      if (!name) {
        continue;
      }
      const id = dashboard.subjectId
        ? normalizeText(await card.locator(dashboard.subjectId).first().textContent().catch(() => "")) || null
        : normalizeText(await card.getAttribute("data-cose-cd").catch(() => "")) || null;
      const status = normalizeText(await card.locator(dashboard.status).first().textContent().catch(() => "")) || null;
      subjects.push({ name, id, status });
    }

    return subjects.length > 0 ? subjects : null;
  } catch {
    return null;
  }
}

async function detectTermInfo(page) {
  try {
    if (!page) {
      return null;
    }

    const dashboard = buildDashboardSelectors();
    const directText = await firstVisibleText(page, [dashboard.termDisplay]);
    const bodyText = directText || normalizeText(await page.locator("body").textContent().catch(() => ""));
    const match = bodyText.match(/(20\d{2})\s*[^0-9]{0,6}\s*([12])\s*(?:학기|semester)/i);
    if (!match) {
      return null;
    }

    return {
      year: match[1],
      term: match[2],
      termKey: `${match[1]}-${match[2]}`
    };
  } catch {
    return null;
  }
}

function formatDateRange(openDate, closeDate) {
  if (!openDate && !closeDate) {
    return null;
  }
  const labels = [openDate, closeDate]
    .filter(Boolean)
    .map((value) => {
      const date = new Date(value);
      return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`;
    });
  return labels.length === 2 ? `${labels[0]} ~ ${labels[1]}` : labels[0] || null;
}

async function detectCurrentWeek(page) {
  try {
    if (!page) {
      return null;
    }
    const detected = await weekDetector.detectCurrentWeek(page);
    return {
      weekNo: Number(detected.weekNo),
      weekTitle: detected.schedule?.weeks?.find((week) => Number(week.week_no) === Number(detected.weekNo))?.week_title || null,
      dateRange: formatDateRange(detected.openDate, detected.closeDate)
    };
  } catch {
    return null;
  }
}

async function detectAll(page) {
  const results = {
    user: null,
    subjects: null,
    term: null,
    week: null,
    detected_at: new Date().toISOString()
  };

  try {
    results.user = await detectUserInfo(page);
  } catch {
    results.user = null;
  }
  try {
    results.subjects = await detectEnrolledSubjects(page);
  } catch {
    results.subjects = null;
  }
  try {
    results.term = await detectTermInfo(page);
  } catch {
    results.term = null;
  }
  try {
    results.week = await detectCurrentWeek(page);
  } catch {
    results.week = null;
  }

  return results;
}

module.exports = {
  detectAll,
  detectCurrentWeek,
  detectEnrolledSubjects,
  detectTermInfo,
  detectUserInfo
};
