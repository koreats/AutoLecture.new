const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const portalDetector = require(path.join(__dirname, "..", "modules", "portal_detector.js"));
const weekDetector = require(path.join(__dirname, "..", "modules", "week_detector.js"));

function createEntry(value, options = {}) {
  return {
    text: value,
    visible: options.visible !== false,
    attrs: options.attrs || {},
    children: options.children || {}
  };
}

function createMockPage(map = {}, bodyText = "") {
  function makeLocator(entries = []) {
    return {
      count: async () => entries.length,
      first: () => makeLocator(entries.length ? [entries[0]] : []),
      nth: (index) => makeLocator(entries[index] ? [entries[index]] : []),
      locator: (selector) => {
        const nested = entries.flatMap((entry) => entry.children?.[selector] || []);
        return makeLocator(nested);
      },
      isVisible: async () => entries[0]?.visible ?? false,
      textContent: async () => entries[0]?.text || "",
      getAttribute: async (name) => entries[0]?.attrs?.[name] || null
    };
  }

  return {
    locator(selector) {
      if (selector === "body") {
        return makeLocator([createEntry(bodyText)]);
      }
      return makeLocator(map[selector] || []);
    }
  };
}

test.afterEach(() => {
  weekDetector.detectCurrentWeek = originalDetectCurrentWeek;
});

const originalDetectCurrentWeek = weekDetector.detectCurrentWeek;

test("detectUserInfo returns null when selectors are missing", async () => {
  const page = createMockPage();
  const result = await portalDetector.detectUserInfo(page);
  assert.equal(result, null);
});

test("detectUserInfo extracts values from portal container text fallback", async () => {
  const page = createMockPage({
    "#appListArea .user_layer .top_inner": [createEntry("이름 정태산 학번 24112128 학과 사회복지학과 학년 3")]
  });
  const result = await portalDetector.detectUserInfo(page);
  assert.equal(result.studentId, "24112128");
  assert.equal(result.name, "정태산 학번");
  assert.equal(result.department, "사회복지학과 학년 3");
});

test("detectEnrolledSubjects returns dashboard card summaries", async () => {
  const page = createMockPage({
    ".contBox[data-cose-cd]": [
      createEntry("", {
        attrs: { "data-cose-cd": "subj_01" },
        children: {
          ".lectureBox strong": [createEntry("노인복지론")],
          ".attndnce p": [createEntry("학습중")]
        }
      })
    ]
  });
  const result = await portalDetector.detectEnrolledSubjects(page);
  assert.equal(result.length, 1);
  assert.equal(result[0].name, "노인복지론");
  assert.equal(result[0].id, "subj_01");
});

test("detectTermInfo returns null gracefully when no term text exists", async () => {
  const page = createMockPage({}, "무관한 본문");
  const result = await portalDetector.detectTermInfo(page);
  assert.equal(result, null);
});

test("detectCurrentWeek wraps week_detector result", async () => {
  weekDetector.detectCurrentWeek = async () => ({
    weekNo: 7,
    openDate: "2025-04-01T00:00:00+09:00",
    closeDate: "2025-04-08T00:00:00+09:00",
    schedule: { weeks: [{ week_no: 7, week_title: "7주차" }] }
  });
  const result = await portalDetector.detectCurrentWeek(createMockPage());
  assert.equal(result.weekNo, 7);
  assert.equal(result.weekTitle, "7주차");
});

test("detectAll returns partial results when one detector fails", async () => {
  weekDetector.detectCurrentWeek = async () => {
    throw new Error("week fail");
  };
  const page = createMockPage({
    ".contBox[data-cose-cd]": [
      createEntry("", {
        attrs: { "data-cose-cd": "subj_01" },
        children: {
          ".lectureBox strong": [createEntry("노인복지론")],
          ".attndnce p": [createEntry("학습중")]
        }
      })
    ]
  }, "2025년 2학기");
  const result = await portalDetector.detectAll(page);
  assert.equal(Array.isArray(result.subjects), true);
  assert.equal(result.term?.termKey, "2025-2");
  assert.equal(result.week, null);
});
