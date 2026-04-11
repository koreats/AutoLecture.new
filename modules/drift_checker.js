function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeSubjects(subjects = []) {
  return subjects
    .map((subject) => ({
      name: normalizeText(subject?.name || subject),
      id: normalizeText(subject?.id || "") || null,
      status: normalizeText(subject?.status || "") || null
    }))
    .filter((subject) => subject.name)
    .sort((left, right) => left.name.localeCompare(right.name));
}

function subjectsDiffer(expectedSubjects, actualSubjects) {
  if (expectedSubjects.length !== actualSubjects.length) {
    return true;
  }
  return expectedSubjects.some((subject, index) => {
    const actual = actualSubjects[index];
    return subject.name !== actual.name || (subject.id || null) !== (actual.id || null);
  });
}

function pushDrift(drifts, field, expected, actual, severity, action) {
  if ((expected ?? null) === (actual ?? null)) {
    return;
  }
  drifts.push({ field, expected: expected ?? null, actual: actual ?? null, severity, action });
}

function checkDrift(detected = {}, profileConfig = {}) {
  const drifts = [];
  const discovered = profileConfig.discovered || {};
  const expectedName = profileConfig.report?.defaults?.student_name || discovered.user?.name || null;
  const expectedDepartment = discovered.user?.department || null;
  const expectedGrade = discovered.user?.grade || null;
  const expectedWeek = discovered.week?.weekNo || null;
  const expectedStudentId = profileConfig.auth?.student_id || discovered.user?.studentId || null;
  const expectedSubjects = normalizeSubjects(profileConfig.subjects || discovered.subjects || []);
  const actualSubjects = normalizeSubjects(detected.subjects || []);
  const expectedTermKey = profileConfig.course?.termKey || discovered.term?.termKey || null;
  const actualTermKey = detected.term?.termKey || null;

  pushDrift(drifts, "name", expectedName, detected.user?.name || null, "info", "info_only");
  pushDrift(drifts, "department", expectedDepartment, detected.user?.department || null, "info", "info_only");
  pushDrift(drifts, "grade", expectedGrade, detected.user?.grade || null, "info", "info_only");
  pushDrift(drifts, "currentWeek", expectedWeek, detected.week?.weekNo || null, "info", "info_only");

  pushDrift(drifts, "studentId", expectedStudentId, detected.user?.studentId || null, "high", "requires_review");
  pushDrift(drifts, "term", expectedTermKey, actualTermKey, "medium", "requires_review");
  if (actualSubjects.length > 0 && subjectsDiffer(expectedSubjects, actualSubjects)) {
    drifts.push({
      field: "subjects",
      expected: expectedSubjects,
      actual: actualSubjects,
      severity: "medium",
      action: "requires_review"
    });
  }

  return {
    hasDrift: drifts.length > 0,
    drifts
  };
}

function applyAutoUpdates(detected = {}, profileConfig = {}) {
  const discovered = profileConfig.discovered || {};
  const next = {
    ...discovered,
    user: {
      ...(discovered.user || {})
    },
    week: {
      ...(discovered.week || {})
    }
  };
  const changedFields = [];

  const candidates = [
    ["name", detected.user?.name || null],
    ["department", detected.user?.department || null],
    ["grade", detected.user?.grade || null]
  ];

  for (const [field, value] of candidates) {
    if (!value || next.user[field] === value) {
      continue;
    }
    next.user[field] = value;
    changedFields.push(field);
  }

  const detectedWeekNo = detected.week?.weekNo || null;
  if (detectedWeekNo && next.week.weekNo !== detectedWeekNo) {
    next.week.weekNo = detectedWeekNo;
    next.week.weekTitle = detected.week?.weekTitle || next.week.weekTitle || null;
    next.week.dateRange = detected.week?.dateRange || next.week.dateRange || null;
    changedFields.push("currentWeek");
  }

  next.detected_at = detected.detected_at || next.detected_at || new Date().toISOString();
  if (detected.user?.studentId) {
    next.user.studentId = detected.user.studentId;
  }
  if (Array.isArray(detected.subjects)) {
    next.subjects = detected.subjects;
  }
  if (detected.term) {
    next.term = detected.term;
  }

  return {
    updatedProfile: next,
    changedFields
  };
}

module.exports = {
  applyAutoUpdates,
  checkDrift
};
