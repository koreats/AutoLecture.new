const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const driftChecker = require(path.join(__dirname, "..", "modules", "drift_checker.js"));

function createProfileConfig(overrides = {}) {
  return {
    auth: { student_id: "24112128" },
    subjects: [{ name: "노인복지론", id: "subj_01" }],
    course: {},
    report: { defaults: { student_name: "정태산" } },
    discovered: {
      user: { department: "사회복지학과", grade: "3", studentId: "24112128" },
      week: { weekNo: 7 },
      term: { termKey: "2025-2" }
    },
    ...overrides
  };
}

test("same values produce no drift", () => {
  const result = driftChecker.checkDrift({
    user: { studentId: "24112128", name: "정태산", department: "사회복지학과", grade: "3" },
    subjects: [{ name: "노인복지론", id: "subj_01" }],
    term: { termKey: "2025-2" },
    week: { weekNo: 7 }
  }, createProfileConfig());

  assert.equal(result.hasDrift, false);
  assert.equal(result.drifts.length, 0);
});

test("name change is info_only drift", () => {
  const result = driftChecker.checkDrift({ user: { name: "정태산2" } }, createProfileConfig());
  assert.equal(result.hasDrift, true);
  assert.equal(result.drifts[0].field, "name");
  assert.equal(result.drifts[0].action, "info_only");
});

test("studentId change is requires_review drift", () => {
  const result = driftChecker.checkDrift({ user: { studentId: "99999999" } }, createProfileConfig());
  assert.equal(result.hasDrift, true);
  const drift = result.drifts.find((entry) => entry.field === "studentId");
  assert.equal(Boolean(drift), true);
  assert.equal(drift.action, "requires_review");
});

test("subjects change is requires_review drift", () => {
  const result = driftChecker.checkDrift({
    subjects: [{ name: "새 과목", id: "subj_99" }]
  }, createProfileConfig());
  assert.equal(result.hasDrift, true);
  const drift = result.drifts.find((entry) => entry.field === "subjects");
  assert.equal(Boolean(drift), true);
  assert.equal(drift.action, "requires_review");
});

test("mixed changes report both drift classes", () => {
  const result = driftChecker.checkDrift({
    user: { name: "정태산2", studentId: "99999999" },
    week: { weekNo: 8 }
  }, createProfileConfig());
  const actions = new Set(result.drifts.map((entry) => entry.action));
  assert.equal(actions.has("info_only"), true);
  assert.equal(actions.has("requires_review"), true);
});

test("applyAutoUpdates updates info_only fields only", () => {
  const result = driftChecker.applyAutoUpdates({
    detected_at: "2026-04-11T00:00:00.000Z",
    user: { name: "정태산2", department: "복지학부", grade: "4", studentId: "99999999" },
    week: { weekNo: 8, weekTitle: "8주차", dateRange: "4/11 ~ 4/18" },
    subjects: [{ name: "새 과목" }],
    term: { termKey: "2025-2" }
  }, createProfileConfig());

  assert.deepEqual(result.changedFields.sort(), ["currentWeek", "department", "grade", "name"].sort());
  assert.equal(result.updatedProfile.user.name, "정태산2");
  assert.equal(result.updatedProfile.user.department, "복지학부");
  assert.equal(result.updatedProfile.user.grade, "4");
  assert.equal(result.updatedProfile.week.weekNo, 8);
  assert.equal(result.updatedProfile.user.studentId, "99999999");
  assert.equal(Array.isArray(result.updatedProfile.subjects), true);
});
