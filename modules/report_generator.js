const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const settings = require(path.join(__dirname, "config_loader.js"));
const subjectContexts = require(path.join(__dirname, "..", "config", "subject_context.json"));
const noteGenerator = require(path.join(__dirname, "note_generator.js"));
const telegram = require(path.join(__dirname, "telegram_handler.js"));
const { writeReportDocx } = require(path.join(__dirname, "report_template.js"));
const { resolveDataFile, resolveSettingsPath } = require(path.join(__dirname, "profile_manager.js"));
const { promisify } = require("util");
const { execFile } = require("child_process");

const execFileAsync = promisify(execFile);

const projectRoot = path.resolve(__dirname, "..");

function getReportConfig() {
  return settings.report || {};
}

function hashText(value, length = 10) {
  return crypto.createHash("sha1").update(String(value || "")).digest("hex").slice(0, length);
}

function sanitizeSegment(value, fallback = "item") {
  const normalized = String(value || "")
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return normalized || fallback;
}

function toRelativeProjectPath(targetPath) {
  return path.relative(projectRoot, targetPath).replace(/\\/g, "/");
}

function resolveProjectPath(relativeOrAbsolutePath) {
  if (!relativeOrAbsolutePath) {
    return null;
  }
  return path.isAbsolute(relativeOrAbsolutePath)
    ? relativeOrAbsolutePath
    : path.resolve(projectRoot, relativeOrAbsolutePath);
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function tokenizeText(value) {
  return normalizeText(value)
    .split(/[^\p{L}\p{N}]+/u)
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length >= 2);
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureDir(targetPath) {
  await fs.mkdir(targetPath, { recursive: true });
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return fallback;
    }
    throw error;
  }
}

function normalizeProfessorName(value) {
  const text = normalizeText(value);
  if (!text) {
    return "";
  }
  return text
    .replace(/\s*\((교수|조교)\)\s*/g, " $1")
    .replace(/\s+/g, " ")
    .trim();
}

async function writeJson(filePath, payload) {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function walkFiles(rootDir, extensions = []) {
  const results = [];

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (!extensions.length || extensions.includes(path.extname(entry.name).toLowerCase())) {
        results.push(fullPath);
      }
    }
  }

  if (await pathExists(rootDir)) {
    await walk(rootDir);
  }
  return results.sort();
}

function buildRunId(subjectId, topicValue) {
  const base = sanitizeSegment(`${subjectId}-${topicValue}`, subjectId || "report");
  return `${base}-${hashText(`${subjectId}:${topicValue}:${Date.now()}`)}`;
}

function getSubjectContext(subjectId) {
  return subjectContexts[subjectId] || {
    name: subjectId,
    field: "미상",
    key_themes: [],
    note_focus: "핵심 개념 중심 정리"
  };
}

async function inferProfessorName(subjectId) {
  const noticesHistoryPath = resolveDataFile("notices_history.json");
  const materialsHistoryPath = resolveSettingsPath(settings.materials?.history_file || "data/materials_history.json");
  const [noticeHistory, materialHistory] = await Promise.all([
    readJson(noticesHistoryPath, { processed_notices: [] }),
    readJson(materialsHistoryPath, { processed_materials: [] })
  ]);

  const counts = new Map();
  const addAuthor = (author) => {
    const normalized = normalizeProfessorName(author);
    if (!normalized) {
      return;
    }
    counts.set(normalized, (counts.get(normalized) || 0) + 1);
  };

  for (const notice of noticeHistory.processed_notices || []) {
    if (notice.subject_id === subjectId) {
      addAuthor(notice.author);
    }
  }
  for (const material of materialHistory.processed_materials || []) {
    if (material.subject_id === subjectId) {
      addAuthor(material.author);
    }
  }

  const sorted = [...counts.entries()].sort((left, right) => right[1] - left[1]);
  return sorted[0]?.[0] || "";
}

async function resolveMetadataDefaults({ subjectId, subjectName, metadata = {} }) {
  const defaults = settings.report?.defaults || {};
  const professorName = metadata.professor_name || await inferProfessorName(subjectId);
  const submissionDate = metadata.submission_date
    || (defaults.submission_date_mode === 'today' ? new Date().toISOString().slice(0, 10) : '');
  const resolved = {
    subject_id: subjectId,
    subject_name: subjectName,
    school_name: metadata.school_name || defaults.school_name || getReportConfig().default_school_name || "숭실사이버대학교",
    student_id: metadata.student_id || settings.auth?.student_id || defaults.student_id || "",
    student_name: metadata.student_name || defaults.student_name || "",
    professor_name: professorName,
    submission_date: submissionDate,
    topic_title: metadata.topic_title || ""
  };
  const missing_fields = [
    'student_id',
    'student_name',
    'professor_name',
    'submission_date'
  ].filter((field) => !normalizeText(resolved[field]));
  return { metadata: resolved, missing_fields };
}

function buildTopicCachePath(subjectId) {
  const config = getReportConfig();
  return path.join(resolveSettingsPath(config.topic_cache_dir || "data/report_topics"), `${subjectId}.json`);
}

function isReportTypeNotice(notice = {}) {
  const sourceText = [
    notice.title,
    notice.summaryTitle,
    notice.overview,
    notice.scheduleSummary,
    notice.requiredActionSummary,
    notice.content,
    ...(notice.keyPoints || []),
    ...(notice.requiredActions || []),
    ...((notice.attachments || []).flatMap((attachment) => [
      attachment.original_name,
      attachment.summary?.summary,
      attachment.summary?.source_excerpt,
      ...(attachment.summary?.practical_details || []),
      ...(attachment.summary?.preserved_points || [])
    ]))
  ].filter(Boolean).join("\n").toLowerCase();

  const strongReportSignals = [
    /본문\s*5장/,
    /관심 있는 .*법 1개/,
    /한계와 보완점/,
    /본인 의견/,
    /참고문헌/,
    /과제 구성 예시/
  ];
  const reportSignals = [
    /레포트/,
    /보고서/,
    /파일 형식.*hwp/,
    /워드/,
    /작성 형식/
  ];
  const exclusionSignals = [
    /객관식/,
    /문항/,
    /정답/,
    /출제/,
    /사지선다/,
    /오지선다/
  ];

  if (strongReportSignals.some((pattern) => pattern.test(sourceText))) {
    return true;
  }

  return reportSignals.some((pattern) => pattern.test(sourceText))
    && !exclusionSignals.some((pattern) => pattern.test(sourceText));
}

function isDocumentAssignmentNotice(notice = {}) {
  const assignmentType = detectAssignmentType(notice);
  return ['report', 'question_set', 'board_post', 'board_reply', 'participation_response', 'generic_document'].includes(assignmentType);
}

function isAdministrativeNotice(sourceText) {
  return /(강의실 이용전 숙지사항|과목 진도율 및 출석 관련 안내|강의실 게시판 사용법|조교 인사|학과홍보|추천도서|격려와 영화|자격증 안내)/.test(sourceText);
}

function hasExplicitWritingAction(sourceText) {
  return /(작성해|작성하여|작성하라|제출하라|제출해야|업로드하라|업로드해야|게시판에.*작성|댓글.*작성|응시-참여.*제출|문항.*작성|정답.*작성|소감문.*작성|후기.*작성)/.test(sourceText);
}

function hasBoardPostingDemand(sourceText) {
  const negativeGuide = /(활용하시면|활용해주시면|질문 가능|질문하세요|의견을 교환|자유롭게 활용|안내드립니다|공간의 성격|궁금한 점은|질의응답을 이용하여)/.test(sourceText);
  const evaluationSignal = /(점수|평가|참여도|가점|감점|반영|마감|기한|기간|제출)/.test(sourceText);
  return /(자유게시판|질의응답|게시판)/.test(sourceText)
    && /(작성해|작성하여|작성하라|올리|등록하라|남기|게시하|참여하라|의견을 남기)/.test(sourceText)
    && evaluationSignal
    && !negativeGuide
    && !/(제출하지 말|점수를 드릴 수 없|인정되지 않음|질문이 있으면|문의는)/.test(sourceText);
}

function hasBoardReplyDemand(sourceText) {
  const negativeGuide = /(댓글도 포함|댓글이 점수에 포함|댓글 작성 시 자동 카운트|답변은 누구나 먼저)/.test(sourceText);
  const evaluationSignal = /(점수|평가|참여도|가점|감점|반영|마감|기한|기간|제출)/.test(sourceText);
  return /(댓글|답글|답변)/.test(sourceText)
    && /(작성해|작성하여|남기|등록하)/.test(sourceText)
    && evaluationSignal
    && !negativeGuide
    && !/(포함됨|자동 반영|점수 기준|질문이 있으면)/.test(sourceText);
}

function hasParticipationResponseDemand(sourceText) {
  const evaluationSignal = /(점수|평가|참여도|가점|감점|반영|마감|기한|기간|제출)/.test(sourceText);
  return /(참여수업|참여형 과제|소감문|소감 작성|느낀 점|느낀점|참여 후기|성찰)/.test(sourceText)
    && evaluationSignal
    && /(작성해|작성하여|제출하라|업로드하라|남기라|올리라)/.test(sourceText);
}

function detectAssignmentType(notice = {}) {
  const sourceText = [
    notice.title,
    notice.summaryTitle,
    notice.overview,
    notice.scheduleSummary,
    notice.requiredActionSummary,
    notice.content,
    ...(notice.keyPoints || []),
    ...(notice.requiredActions || []),
    ...((notice.attachments || []).flatMap((attachment) => [
      attachment.original_name,
      attachment.summary?.summary,
      attachment.summary?.source_excerpt,
      ...(attachment.summary?.practical_details || []),
      ...(attachment.summary?.preserved_points || [])
    ]))
  ].filter(Boolean).join("\n").toLowerCase();

  if (isAdministrativeNotice(sourceText)) {
    return 'document';
  }

  if (isReportTypeNotice(notice)) {
    return 'report';
  }
  if (/(객관식|문항|정답|출제|사지선다|오지선다)/.test(sourceText) && hasExplicitWritingAction(sourceText)) {
    return 'question_set';
  }
  if (hasParticipationResponseDemand(sourceText)) {
    return 'participation_response';
  }
  if (hasBoardReplyDemand(sourceText)) {
    return 'board_reply';
  }
  if (hasBoardPostingDemand(sourceText)) {
    return 'board_post';
  }
  const hasDocumentAction = /(작성|제출|업로드|응시-참여|양식|분량|파일 형식|워드|docx|hwp|hwpx|표지|보고서|레포트|문항|정답|소감문|후기)/.test(sourceText)
    && hasExplicitWritingAction(sourceText);
  const scheduleOnly = /(일정표|과목 진도율|출석 관련 안내|퀴즈, 과제, 기말고사 일정|학기말시험|출석 현황|강의실 이용전 숙지사항|강의실 안내 관련 공지|안녕하세요\. 수업조교 입니다\.|학과홍보)/.test(sourceText)
    && !/(작성해|작성하여|제출하시면|응시-참여 버튼|과제를 제출|문항을 출제|정답도 작성)/.test(sourceText);
  if (hasDocumentAction && !scheduleOnly) {
    return 'generic_document';
  }
  return 'document';
}

function findNearestDueDate(dates = []) {
  return [...dates].sort()[0] || null;
}

function extractDatesFromText(text, fallbackYear = String(new Date().getFullYear())) {
  const matches = [...text.matchAll(/(20\d{2})[.-](\d{1,2})[.-](\d{1,2})/g)]
    .map((match) => `${match[1]}-${String(match[2]).padStart(2, "0")}-${String(match[3]).padStart(2, "0")}`);
  const monthDayMatches = [...text.matchAll(/(\d{1,2})월\s*(\d{1,2})일/g)]
    .map((match) => `${fallbackYear}-${String(match[1]).padStart(2, "0")}-${String(match[2]).padStart(2, "0")}`);
  return [...new Set([...matches, ...monthDayMatches])].sort();
}

function extractCandidateDates(notice = {}) {
  const text = [
    notice.scheduleSummary,
    notice.requiredActionSummary,
    notice.content,
    ...((notice.attachments || []).flatMap((attachment) => [
      attachment.summary?.summary,
      attachment.summary?.source_excerpt,
      ...(attachment.summary?.practical_details || []),
      ...(attachment.summary?.preserved_points || [])
    ]))
  ].filter(Boolean).join("\n");
  const fallbackYear = String(notice.date || '').slice(0, 4) || String(new Date().getFullYear());
  return extractDatesFromText(text, fallbackYear);
}

async function listReportableSubjects() {
  const noticesHistoryPath = path.resolve(projectRoot, "data", "notices_history.json");
  const history = await readJson(noticesHistoryPath, { processed_notices: [] });
  const candidates = [];

  for (const notice of history.processed_notices || []) {
    if (!isDocumentAssignmentNotice(notice)) {
      continue;
    }
    const assignmentBrief = buildAssignmentBrief(notice);
    const dueDates = assignmentBrief.due_dates;
    candidates.push({
      subject_id: notice.subject_id,
      subject_name: notice.subject_name,
      notice_id: notice.notice_id,
      notice_title: notice.summaryTitle || notice.title,
      due_dates: dueDates,
      nearest_due_date: assignmentBrief.assignment_type === 'question_set' || assignmentBrief.assignment_type === 'report'
        ? (dueDates[dueDates.length - 1] || null)
        : findNearestDueDate(dueDates),
      rationale: notice.requiredActionSummary || notice.scheduleSummary || notice.overview || "레포트형 과제 공지로 분류됨",
      assignment_brief: assignmentBrief
    });
  }

  const bySubject = new Map();
  for (const candidate of candidates) {
    const existing = bySubject.get(candidate.subject_id);
    if (!existing) {
      bySubject.set(candidate.subject_id, candidate);
      continue;
    }
    const existingDue = existing.nearest_due_date || "9999-12-31";
    const candidateDue = candidate.nearest_due_date || "9999-12-31";
    if (candidateDue < existingDue) {
      bySubject.set(candidate.subject_id, candidate);
    }
  }

  return {
    generated_at: new Date().toISOString(),
    subjects: [...bySubject.values()].sort((left, right) => {
      const leftDue = left.nearest_due_date || "9999-12-31";
      const rightDue = right.nearest_due_date || "9999-12-31";
      return leftDue.localeCompare(rightDue);
    })
  };
}

async function describeAssignmentSubject(subjectId) {
  const listing = await listReportableSubjects();
  const subject = listing.subjects.find((entry) => entry.subject_id === subjectId);
  if (!subject) {
    throw new Error(`No document assignment candidate found for ${subjectId}`);
  }
  const assignmentType = subject.assignment_brief?.assignment_type || 'document';
  const nextStep = assignmentType === 'report'
    ? {
        action: 'list-topics',
        command: `node scripts/generate_report_draft.js --subject-id=${subjectId} --list-topics=true`
      }
    : {
        action: 'generate-question-set-document',
        command: null
      };
  return {
    generated_at: new Date().toISOString(),
    subject,
    assignment_type: assignmentType,
    next_step: nextStep
  };
}

function buildAssignmentBrief(notice = {}) {
  const textPool = [
    notice.title,
    notice.summaryTitle,
    notice.overview,
    notice.scheduleSummary,
    notice.requiredActionSummary,
    notice.content,
    ...(notice.keyPoints || []),
    ...(notice.requiredActions || []),
    ...((notice.attachments || []).flatMap((attachment) => [
      attachment.original_name,
      attachment.summary?.summary,
      attachment.summary?.source_excerpt,
      ...(attachment.summary?.practical_details || []),
      ...(attachment.summary?.preserved_points || [])
    ]))
  ].filter(Boolean);
  const allText = textPool.join("\n");
  const fallbackYear = String(notice.date || '').slice(0, 4) || String(new Date().getFullYear());
  const assignmentType = detectAssignmentType(notice);
  const relevantTexts = textPool.filter((text) => {
    const source = String(text || "");
    if (assignmentType === 'report') {
      return /(과제|레포트|보고서|본문|참고문헌|표지|워드|hwp|제출|마감|본인 의견|한계와 보완점)/.test(source);
    }
    if (assignmentType === 'question_set') {
      return /(과제|제출|문항|정답|출제|범위|마감)/.test(source);
    }
    return /(과제|제출|작성|양식|분량|마감)/.test(source);
  });
  const dueDates = extractDatesFromText(relevantTexts.join("\n"), fallbackYear);
  const mustInclude = [];
  const mustAvoid = [];
  const gradingFocus = [];
  const sourceLower = allText.toLowerCase();
  if (/정답/.test(sourceLower)) mustInclude.push('정답 포함');
  if (/객관식/.test(sourceLower)) mustInclude.push('객관식 형식 유지');
  if (/본문\s*5장|a4[^\n]*5장/i.test(allText)) mustInclude.push('본문 5장 분량 준수');
  if (/핵심 조항/.test(allText)) mustInclude.push('핵심 조항 정리');
  if (/한계와 보완점/.test(allText)) mustInclude.push('한계와 보완점 포함');
  if (/본인 의견/.test(allText)) mustInclude.push('본인 의견 포함');
  if (/표지/.test(allText)) mustInclude.push('표지 작성');
  if (/표절|복사.?붙여넣기|공동작성|유료사이트 활용/.test(allText)) mustAvoid.push('표절/복붙/공동작성/유료사이트 자료 사용 금지');
  if (/답을 작성 안하시면 감점/.test(allText)) mustAvoid.push('정답 누락 금지');
  if (/게시글 수|참여 횟수|댓글/.test(allText)) gradingFocus.push('참여 횟수 및 기준 충족');
  if (/객관식 문제 20문항/.test(allText)) gradingFocus.push('20문항 수량과 범위 충족');
  if (/핵심 조항|보완점|본인 의견/.test(allText)) gradingFocus.push('법조항 요약, 한계/보완점, 의견 균형');
  return {
    subject_id: notice.subject_id,
    subject_name: notice.subject_name,
    notice_id: notice.notice_id,
    notice_title: notice.summaryTitle || notice.title,
    assignment_type: assignmentType,
    due_dates: dueDates,
    topic_requirement: normalizeText((allText.match(/관심 있는 .*법 1개[^\n]*/)?.[0]) || ""),
    length_requirement: normalizeText((allText.match(/본문\s*\d+장[^\n]*/)?.[0]) || (allText.match(/A4[^\n]*\d+장[^\n]*/)?.[0]) || ""),
    format_requirement: normalizeText((allText.match(/파일 형식[^\n]*/)?.[0]) || (allText.match(/hwp[^\n]*워드[^\n]*/i)?.[0]) || ""),
    method_requirement: normalizeText((allText.match(/제출[^\n]*/)?.[0]) || (allText.match(/평가[^\n]*응시-참여[^\n]*/)?.[0]) || ""),
    scope_requirement: normalizeText((allText.match(/범위[^\n]*/)?.[0]) || (allText.match(/주차[^\n]*/)?.[0]) || ""),
    submission_channel: /(응시-참여)/.test(allText) ? 'lms-evaluation' : /(게시판|자유게시판|질의응답)/.test(allText) ? 'board' : 'document-upload',
    tone_expectation: assignmentType === 'report' ? 'academic' : assignmentType === 'question_set' ? 'instructional' : 'conversational',
    grading_focus: [...new Set(gradingFocus)].slice(0, 6),
    must_include: [...new Set(mustInclude)].slice(0, 8),
    must_avoid: [...new Set(mustAvoid)].slice(0, 8),
    rubric_inference: [...new Set(gradingFocus.concat(mustInclude).concat(mustAvoid))].slice(0, 8),
    cautions: [...new Set(textPool.filter((text) => /(유의|주의|표절|복사|공동작성|0점|감점)/.test(String(text))))].slice(0, 8),
    source_excerpt: normalizeText(allText).slice(0, Number(getReportConfig().research_excerpt_chars || 1200))
  };
}

function buildRunPaths(subjectId, runId) {
  const config = getReportConfig();
  const draftRoot = path.join(resolveSettingsPath(config.draft_root_dir || "data/report_drafts"), subjectId, runId);
  const researchRoot = path.join(resolveSettingsPath(config.research_root_dir || "data/report_research"), subjectId, runId);
  return {
    draftRoot,
    researchRoot,
    statePath: path.join(draftRoot, "state.json"),
    topicPath: path.join(researchRoot, "topic_candidates.json"),
    selectionPath: path.join(researchRoot, "selection.json"),
    researchBundlePath: path.join(researchRoot, "research_bundle.json"),
    draftJsonPath: path.join(draftRoot, "draft.json"),
    draftMarkdownPath: path.join(draftRoot, "draft.md"),
    docxPath: path.join(draftRoot, "report.docx"),
    sendResultPath: path.join(draftRoot, "send_result.json")
  };
}

function sanitizeFilenameSegment(value, fallback = 'document') {
  const normalized = String(value || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return normalized || fallback;
}

function buildOutputFilenameBase(metadata = {}, title = '', documentType = 'assignment') {
  const subject = sanitizeFilenameSegment(metadata.subject_name || metadata.subject_id || '과목');
  const main = sanitizeFilenameSegment(title || metadata.topic_title || '과제물');
  const kind = sanitizeFilenameSegment(documentType, 'assignment');
  return `${subject}_${main}_${kind}`;
}

function sanitizeFilenameSegment(value, fallback = 'document') {
  const normalized = String(value || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return normalized || fallback;
}

function buildOutputFilenameBase(metadata = {}, title = '', documentType = 'assignment') {
  const subject = sanitizeFilenameSegment(metadata.subject_name || metadata.subject_id || '과목');
  const main = sanitizeFilenameSegment(title || metadata.topic_title || '과제물');
  const kind = sanitizeFilenameSegment(documentType, 'assignment');
  return `${subject}_${main}_${kind}`;
}

async function writeRunState(paths, state) {
  await writeJson(paths.statePath, {
    updated_at: new Date().toISOString(),
    ...state
  });
}

function parseWeekLectureFromNotePath(notePath) {
  const normalized = notePath.replace(/\\/g, "/");
  const match = normalized.match(/data\/notes\/(subj_\d+)\/w(\d+)\/lec(\d+)\.md$/);
  if (!match) {
    return null;
  }
  return {
    subject_id: match[1],
    week_no: Number(match[2]),
    lecture_no: Number(match[3])
  };
}

function stripMarkdown(text) {
  return String(text || "")
    .replace(/^#+\s+/gm, "")
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .replace(/[>*`_-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function collectNoteSources(subjectId) {
  const noteRoot = path.resolve(projectRoot, "data", "notes", subjectId);
  const files = await walkFiles(noteRoot, [".md"]);
  const excerptChars = Number(getReportConfig().research_excerpt_chars || 1200);
  const sources = [];
  for (const filePath of files) {
    const parsed = parseWeekLectureFromNotePath(filePath);
    const markdown = await fs.readFile(filePath, "utf8");
    const title = markdown.split("\n").find((line) => line.startsWith("# "))?.replace(/^#\s+/, "") || path.basename(filePath, ".md");
    sources.push({
      source_id: `note:${subjectId}:w${String(parsed?.week_no || 0).padStart(2, "0")}:lec${parsed?.lecture_no || 0}`,
      source_type: "note",
      subject_id: subjectId,
      title,
      week_no: parsed?.week_no || null,
      lecture_no: parsed?.lecture_no || null,
      path: toRelativeProjectPath(filePath),
      excerpt: stripMarkdown(markdown).slice(0, excerptChars)
    });
  }
  return sources;
}

async function collectMaterialSources(subjectId) {
  const materialsHistoryPath = resolveSettingsPath(settings.materials?.history_file || "data/materials_history.json");
  const history = await readJson(materialsHistoryPath, { processed_materials: [] });
  return (history.processed_materials || [])
    .filter((material) => material.subject_id === subjectId)
    .map((material) => ({
      source_id: `material:${material.material_key}`,
      source_type: "material",
      subject_id: subjectId,
      title: material.title,
      date: material.date || null,
      author: material.author || null,
      summary: material.index?.summary || material.content || "",
      excerpt: normalizeText([material.index?.source_excerpt, ...(material.index?.preserved_points || []), material.index?.snippet, material.index?.summary, material.content].filter(Boolean).join(" "))
        .slice(0, Number(getReportConfig().research_excerpt_chars || 1200)),
      keywords: material.index?.keywords || [],
      material_key: material.material_key,
      path: material.files?.[0]?.local_path || null,
      drive_url: material.files?.find((file) => file.drive?.url)?.drive?.url || null
    }));
}

async function collectNoticeSources(subjectId) {
  const noticesHistoryPath = path.resolve(projectRoot, "data", "notices_history.json");
  const history = await readJson(noticesHistoryPath, { processed_notices: [] });
  return (history.processed_notices || [])
    .filter((notice) => notice.subject_id === subjectId)
    .map((notice) => ({
      source_id: `notice:${subjectId}:${notice.notice_id}`,
      source_type: "notice",
      subject_id: subjectId,
      title: notice.summaryTitle || notice.title,
      date: notice.date || null,
      author: notice.author || null,
      summary: notice.overview || notice.content || "",
      excerpt: normalizeText([
        notice.overview,
        ...(notice.keyPoints || []),
        notice.requiredActionSummary,
        notice.scheduleSummary
      ].filter(Boolean).join(" ")).slice(0, Number(getReportConfig().research_excerpt_chars || 1200)),
      importance: notice.importance || "general",
      notice_id: notice.notice_id
    }));
}

function buildSourceDigest(subjectContext, noteSources, materialSources, noticeSources) {
  return {
    subject: {
      id: subjectContext.id,
      name: subjectContext.name,
      field: subjectContext.field,
      key_themes: subjectContext.key_themes,
      note_focus: subjectContext.note_focus
    },
    note_count: noteSources.length,
    material_count: materialSources.length,
    notice_count: noticeSources.length,
    note_titles: noteSources.slice(0, 8).map((source) => source.title),
    material_titles: materialSources.slice(0, 8).map((source) => ({ title: source.title, summary: source.summary })),
    notice_titles: noticeSources.slice(0, 8).map((source) => ({ title: source.title, summary: source.summary, importance: source.importance }))
  };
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

function normalizeDifficulty(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (["low", "medium", "high"].includes(normalized)) {
    return normalized;
  }
  return "medium";
}

function normalizeTopicCandidate(rawCandidate, subjectContext, fallbackSourceCount = 0) {
  const title = normalizeText(rawCandidate.title || rawCandidate.topic || rawCandidate.name || "");
  const keywords = Array.isArray(rawCandidate.keywords)
    ? rawCandidate.keywords.map((entry) => normalizeText(entry)).filter(Boolean).slice(0, 8)
    : [];
  const sourceRefs = Array.isArray(rawCandidate.source_refs)
    ? rawCandidate.source_refs.map((entry) => normalizeText(entry)).filter(Boolean)
    : [];
  const topicId = sanitizeSegment(`${subjectContext.id}-${title}-${hashText(title)}`, `${subjectContext.id}-topic`);
  return {
    topic_id: topicId,
    title: title || `${subjectContext.name} 레포트 주제`,
    subject_id: subjectContext.id,
    subject_name: subjectContext.name,
    rationale: normalizeText(rawCandidate.rationale || rawCandidate.selection_reason || "로컬 자료 기반 레포트 후보"),
    source_count: Number(rawCandidate.source_count || sourceRefs.length || fallbackSourceCount || 0),
    expected_difficulty: normalizeDifficulty(rawCandidate.expected_difficulty || rawCandidate.difficulty),
    keywords,
    source_refs: sourceRefs
  };
}

function buildFallbackTopicCandidates(subjectContext, noteSources, materialSources, noticeSources, limit) {
  const candidates = [];
  for (const material of materialSources.slice(0, limit)) {
    candidates.push(normalizeTopicCandidate({
      title: `${subjectContext.name}: ${material.title}를 중심으로 본 ${subjectContext.key_themes[0] || "핵심 개념"}`,
      rationale: `${material.title}와 강의 노트, 관련 공지를 함께 활용할 수 있는 주제입니다.`,
      source_count: noteSources.length + 1 + noticeSources.length,
      expected_difficulty: "medium",
      keywords: [...(material.keywords || []).slice(0, 4), ...(subjectContext.key_themes || []).slice(0, 2)],
      source_refs: [material.source_id]
    }, subjectContext, noteSources.length + 1 + noticeSources.length));
  }
  if (!candidates.length) {
    for (const theme of (subjectContext.key_themes || []).slice(0, limit)) {
      candidates.push(normalizeTopicCandidate({
        title: `${subjectContext.name}에서 ${theme}의 의미와 실천적 함의`,
        rationale: `${subjectContext.name}의 핵심 테마인 ${theme}를 중심으로 노트와 자료를 묶어 정리할 수 있습니다.`,
        source_count: noteSources.length + materialSources.length + noticeSources.length,
        expected_difficulty: "medium",
        keywords: [theme, ...subjectContext.key_themes.filter((entry) => entry !== theme).slice(0, 2)],
        source_refs: []
      }, subjectContext, noteSources.length + materialSources.length + noticeSources.length));
    }
  }
  return candidates.slice(0, limit);
}

function buildTopicCandidatePrompt(subjectContext, digest, limit) {
  return [
    "다음 대학 강의 자료를 바탕으로 제출용 레포트 주제 후보를 JSON으로 제안하라.",
    "",
    `과목명: ${subjectContext.name}`,
    `분야: ${subjectContext.field}`,
    `핵심 테마: ${(subjectContext.key_themes || []).join(", ")}`,
    `후보 수: ${limit}`,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "candidates": [',
    "    {",
    '      "title": "레포트 제목",',
    '      "rationale": "주제 선정 근거",',
    '      "source_count": 3,',
    '      "expected_difficulty": "low|medium|high",',
    '      "keywords": ["핵심 키워드"],',
    '      "source_refs": ["material:...", "note:..."]',
    "    }",
    "  ]",
    "}",
    "",
    "규칙:",
    "- 실제 강의자료/노트/공지에 근거한 주제만 제안한다.",
    "- 학생이 바로 보고 선택할 수 있게 제목은 구체적으로 작성한다.",
    "- source_refs는 있으면 포함하되 모르면 빈 배열 허용.",
    "- JSON만 출력한다.",
    "",
    "로컬 자료 요약:",
    JSON.stringify(digest, null, 2)
  ].join("\n");
}

async function collectLocalSourceSets(subjectId) {
  const subjectContext = { id: subjectId, ...getSubjectContext(subjectId) };
  const [noteSources, materialSources, noticeSources] = await Promise.all([
    collectNoteSources(subjectId),
    collectMaterialSources(subjectId),
    collectNoticeSources(subjectId)
  ]);
  return {
    subjectContext,
    noteSources,
    materialSources,
    noticeSources
  };
}

async function generateTopicCandidates(options = {}) {
  const subjectId = String(options.subjectId || "").trim();
  if (!subjectId) {
    throw new Error("subjectId is required to generate topic candidates.");
  }
  const limit = Number(options.limit || getReportConfig().topic_candidate_limit || 5);
  const { subjectContext, noteSources, materialSources, noticeSources } = await collectLocalSourceSets(subjectId);
  const digest = buildSourceDigest(subjectContext, noteSources, materialSources, noticeSources);
  let candidates;
  try {
    const sessionId = `autolecture-report-topics:${subjectId}`;
    const response = await noteGenerator.callOpenClaw(buildTopicCandidatePrompt(subjectContext, digest, limit), sessionId);
    const parsed = JSON.parse(extractJsonObject(response));
    candidates = (parsed.candidates || []).map((candidate) => normalizeTopicCandidate(candidate, subjectContext, noteSources.length + materialSources.length + noticeSources.length));
  } catch (error) {
    candidates = buildFallbackTopicCandidates(subjectContext, noteSources, materialSources, noticeSources, limit);
  }

  const result = {
    generated_at: new Date().toISOString(),
    subject_id: subjectId,
    subject_name: subjectContext.name,
    candidates: candidates.slice(0, limit),
    source_overview: {
      note_count: noteSources.length,
      material_count: materialSources.length,
      notice_count: noticeSources.length
    }
  };
  await writeJson(buildTopicCachePath(subjectId), result);
  return result;
}

function scoreSourceAgainstTopic(source, topic) {
  const haystack = tokenizeText([
    source.title,
    source.summary,
    source.excerpt,
    ...(source.keywords || [])
  ].filter(Boolean).join(" "));
  const haystackSet = new Set(haystack);
  const needles = new Set(tokenizeText([
    topic.title,
    topic.rationale,
    ...(topic.keywords || [])
  ].filter(Boolean).join(" ")));
  let score = 0;
  for (const token of needles) {
    if (haystackSet.has(token)) {
      score += 1;
    }
  }
  return score;
}

function sortSourcesByScore(sources, topic, limit) {
  return [...sources]
    .map((source) => ({ source, score: scoreSourceAgainstTopic(source, topic) }))
    .sort((left, right) => right.score - left.score)
    .map((entry) => entry.source)
    .slice(0, limit);
}

async function fetchWebSource(url) {
  const timeoutMs = Number(getReportConfig().web_fetch_timeout_ms || 15000);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const html = await response.text();
    const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() || url;
    const excerpt = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, Number(getReportConfig().web_fetch_max_chars || 4000));
    return {
      source_id: `web:${hashText(url, 8)}`,
      source_type: "web",
      title,
      url,
      fetched_at: new Date().toISOString(),
      excerpt,
      summary: excerpt.slice(0, Number(getReportConfig().research_excerpt_chars || 1200))
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

function buildResearchBundlePrompt(topic, bundle) {
  return [
    "다음 레포트 주제를 위해 연구 번들을 요약하고 논지 방향을 제안하라. JSON만 출력한다.",
    "",
    `과목명: ${bundle.subject_name}`,
    `주제: ${topic.title}`,
    `주제 선정 근거: ${topic.rationale}`,
    bundle.assignment_brief ? `과제 요구사항: ${JSON.stringify(bundle.assignment_brief, null, 2)}` : null,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "research_focus": "핵심 논지 1~2문장",',
    '  "recommended_angle": "어떤 관점으로 쓰면 좋은지",',
    '  "must_cover_points": ["반드시 다룰 논점"],',
    '  "gaps": ["추가 확인이 필요한 점"]',
    "}",
    "",
    JSON.stringify({
      topic,
      notes: bundle.local_note_sources.map((source) => ({ id: source.source_id, title: source.title, excerpt: source.excerpt })),
      materials: bundle.material_sources.map((source) => ({ id: source.source_id, title: source.title, summary: source.summary })),
      notices: bundle.notice_sources.map((source) => ({ id: source.source_id, title: source.title, summary: source.summary })),
      web: bundle.web_sources.map((source) => ({ id: source.source_id, title: source.title, excerpt: source.excerpt }))
    }, null, 2)
  ].filter(Boolean).join("\n");
}

async function buildResearchBundle(options = {}) {
  const subjectId = String(options.subjectId || "").trim();
  const topic = options.topic;
  if (!subjectId || !topic) {
    throw new Error("subjectId and topic are required to build a research bundle.");
  }
  const runId = options.runId || buildRunId(subjectId, topic.topic_id || topic.title);
  const paths = buildRunPaths(subjectId, runId);
  const { subjectContext, noteSources, materialSources, noticeSources } = await collectLocalSourceSets(subjectId);
  const localNoteSources = sortSourcesByScore(noteSources, topic, 6);
  const materialMatches = sortSourcesByScore(materialSources, topic, 5);
  const noticeMatches = sortSourcesByScore(noticeSources, topic, 5);
  const webUrls = Array.isArray(options.webUrls) ? options.webUrls.filter(Boolean) : [];
  const webSources = [];
  for (const url of webUrls) {
    try {
      webSources.push(await fetchWebSource(url));
    } catch (error) {
      webSources.push({
        source_id: `web:${hashText(url, 8)}`,
        source_type: "web",
        title: url,
        url,
        fetched_at: new Date().toISOString(),
        excerpt: "",
        summary: "",
        error: error.message
      });
    }
  }

  const bundle = {
    generated_at: new Date().toISOString(),
    run_id: runId,
    subject_id: subjectId,
    subject_name: subjectContext.name,
    topic,
    assignment_brief: options.assignmentBrief || null,
    local_note_sources: localNoteSources,
    material_sources: materialMatches,
    notice_sources: noticeMatches,
    web_sources: webSources,
    source_counts: {
      notes: localNoteSources.length,
      materials: materialMatches.length,
      notices: noticeMatches.length,
      web: webSources.length
    }
  };

  try {
    const sessionId = `autolecture-report-research:${subjectId}:${topic.topic_id || hashText(topic.title)}`;
    const response = await noteGenerator.callOpenClaw(buildResearchBundlePrompt(topic, bundle), sessionId);
    bundle.analysis = JSON.parse(extractJsonObject(response));
  } catch (error) {
    bundle.analysis = {
      research_focus: topic.rationale,
      recommended_angle: `${subjectContext.name}의 핵심 개념과 실제 자료를 연결하는 방식으로 전개`,
      must_cover_points: [...(topic.keywords || []).slice(0, 5)],
      gaps: webSources.filter((source) => source.error).map((source) => `${source.url}: ${source.error}`)
    };
  }

  await writeJson(paths.selectionPath, topic);
  await writeJson(paths.researchBundlePath, bundle);
  await writeRunState(paths, {
    status: "research_bundle_ready",
    subject_id: subjectId,
    topic_id: topic.topic_id,
    research_bundle_path: toRelativeProjectPath(paths.researchBundlePath)
  });

  return {
    runId,
    paths,
    bundle
  };
}

function buildAssignmentPlanPrompt(topic, metadata, bundle) {
  return [
    "다음 제출용 문서 작성을 위한 실행 계획을 JSON으로 작성하라.",
    "",
    `과목명: ${metadata.subject_name}`,
    `주제: ${topic.title}`,
    bundle.assignment_brief ? `과제 요구사항: ${JSON.stringify(bundle.assignment_brief, null, 2)}` : null,
    `연구 초점: ${bundle.analysis?.research_focus || ''}`,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "goal": "과제 목표 1문장",',
    '  "document_type": "report|document",',
    '  "sections": ["작성 섹션 순서"],',
    '  "research_tasks": ["추가 자료 수집 작업"],',
    '  "verification_plan": ["사실검증/할루시네이션 방지 계획"],',
    '  "writing_notes": ["작성시 유의사항"]',
    "}",
    "",
    "JSON만 출력한다."
  ].filter(Boolean).join("\n");
}

function buildOutlinePrompt(topic, metadata, bundle) {
  return [
    "다음 대학 레포트를 위한 개요를 JSON으로 작성하라.",
    "",
    `과목명: ${metadata.subject_name}`,
    `주제: ${topic.title}`,
    `선정 근거: ${topic.rationale}`,
    `연구 초점: ${bundle.analysis?.research_focus || "없음"}`,
    bundle.assignment_brief ? `과제 요구사항: ${JSON.stringify(bundle.assignment_brief, null, 2)}` : null,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "thesis": "중심 논지 1문장",',
    '  "introduction_focus": ["서론에서 다룰 포인트"],',
    '  "body_sections": [',
    "    {",
    '      "heading": "본론 섹션 제목",',
    '      "points": ["핵심 논점"],',
    '      "subsections": ["세부 소제목"]',
    "    }",
    "  ],",
    '  "conclusion_focus": ["결론에서 정리할 포인트"]',
    "}",
    "",
    JSON.stringify({
      notes: bundle.local_note_sources.map((source) => ({ title: source.title, excerpt: source.excerpt })),
      materials: bundle.material_sources.map((source) => ({ title: source.title, summary: source.summary })),
      notices: bundle.notice_sources.map((source) => ({ title: source.title, summary: source.summary })),
      web: bundle.web_sources.map((source) => ({ title: source.title, excerpt: source.excerpt }))
    }, null, 2)
  ].filter(Boolean).join("\n");
}

function buildDraftPrompt(topic, metadata, bundle, plan, outline, references) {
  return [
    "다음 대학 제출용 문서 초안을 JSON으로 작성하라. 한국어 학부 과제 제출용 문체를 사용하라.",
    "",
    `과목명: ${metadata.subject_name}`,
    `주제: ${topic.title}`,
    `학번: ${metadata.student_id}`,
    `이름: ${metadata.student_name}`,
    `교수명: ${metadata.professor_name}`,
    `제출일: ${metadata.submission_date}`,
    bundle.assignment_brief ? `과제 요구사항: ${JSON.stringify(bundle.assignment_brief, null, 2)}` : null,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "report_title": "최종 제목",',
    '  "introduction": ["서론 문단"],',
    '  "body_sections": [',
    "    {",
    '      "heading": "본론 섹션",',
    '      "paragraphs": ["문단"],',
    '      "subsections": [{"heading": "세부 소제목", "paragraphs": ["문단"]}]',
    "    }",
    "  ],",
    '  "conclusion": ["결론 문단"]',
    "}",
    "",
    "규칙:",
    "- 서론/본론/결론 구조를 유지한다.",
    "- 실제 제공된 자료 안에서만 논지를 전개한다.",
    "- 허위 통계, 허위 법 조항, 허위 인용을 만들지 않는다.",
    "- 과제 요구사항의 주제, 분량, 형식, 유의사항을 반드시 반영한다.",
    "- 참고문헌은 아래 목록만 사용한다.",
    "- JSON만 출력한다.",
    "",
    "작성 계획:",
    JSON.stringify(plan, null, 2),
    "",
    "개요:",
    JSON.stringify(outline, null, 2),
    "",
    "연구 번들 요약:",
    JSON.stringify(bundle.analysis || {}, null, 2),
    "",
    "참고문헌 후보:",
    JSON.stringify(references, null, 2)
  ].filter(Boolean).join("\n");
}

function buildQuestionSetPrompt(metadata, bundle) {
  const scope = bundle.assignment_brief?.question_set_scope || 'questions_with_answers';
  return [
    "다음 과제는 객관식 문제 출제형 과제다. 제출용 문제지 초안을 JSON으로 작성하라.",
    "",
    `과목명: ${metadata.subject_name}`,
    bundle.assignment_brief ? `과제 요구사항: ${JSON.stringify(bundle.assignment_brief, null, 2)}` : null,
    `선택한 출력 범위: ${scope}`,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "document_title": "최종 제목",',
    '  "instructions": ["제출 전 확인용 안내"],',
    '  "questions": [',
    '    { "no": 1, "question": "문항 본문", "difficulty": "easy|medium|hard", "source_week": "1주차", "options": ["1) ...", "2) ...", "3) ...", "4) ..."], "answer": "2", "rationale": "정답 근거" }',
    "  ]",
    "}",
    "",
    "규칙:",
    "- 과제 공지의 범위와 형식을 반드시 따른다.",
    "- 문제는 수업자료 기반으로만 만든다.",
    "- 전체 문항은 범위를 고르게 반영한다.",
    "- 난이도는 쉬움/보통/어려움이 섞이도록 한다.",
    "- 선택지는 길이와 형태가 지나치게 들쭉날쭉하지 않게 맞춘다.",
    "- 정답 근거는 수업자료 기준으로 간단하지만 분명하게 적는다.",
    "- scope가 questions_only면 answer와 rationale은 최소화하고, questions_with_answers면 정답을 포함하고, questions_with_answers_and_rationale면 정답과 해설을 충분히 포함한다.",
    "- 정답과 간단한 근거를 함께 제시한다.",
    "- JSON만 출력한다.",
    "",
    JSON.stringify({
      notes: bundle.local_note_sources.map((source) => ({ title: source.title, excerpt: source.excerpt })),
      materials: bundle.material_sources.map((source) => ({ title: source.title, summary: source.summary })),
      notices: bundle.notice_sources.map((source) => ({ title: source.title, summary: source.summary }))
    }, null, 2)
  ].filter(Boolean).join("\n");
}

function normalizeQuestionSetPayload(rawPayload = {}, subjectName = "") {
  const questions = Array.isArray(rawPayload.questions)
    ? rawPayload.questions.map((question, index) => ({
        no: Number(question.no || index + 1),
        question: normalizeText(question.question || ""),
        difficulty: normalizeText(question.difficulty || "medium"),
        source_week: normalizeText(question.source_week || ""),
        options: Array.isArray(question.options) ? question.options.map((option) => normalizeText(option)).filter(Boolean) : [],
        answer: normalizeText(question.answer || ""),
        rationale: normalizeText(question.rationale || "")
      }))
    : [];
  return {
    document_title: normalizeText(rawPayload.document_title || `${subjectName} 과제 제출본`),
    instructions: Array.isArray(rawPayload.instructions) ? rawPayload.instructions.map((entry) => normalizeText(entry)).filter(Boolean) : [],
    questions
  };
}

function buildQuestionSetDraftStructure(metadata, questionSet, references) {
  const bodySections = [
    {
      heading: "문제지",
      paragraphs: [],
      subsections: questionSet.questions.map((question) => ({
        heading: `${question.no}번`,
        paragraphs: [question.question, ...question.options].filter(Boolean)
      }))
    },
    {
      heading: "정답표",
      paragraphs: questionSet.questions.map((question) => `${question.no}번 정답: ${question.answer}${question.rationale ? ` — ${question.rationale}` : ""}`),
      subsections: []
    }
  ];
  return {
    report_title: questionSet.document_title,
    introduction: questionSet.instructions.length ? questionSet.instructions : [`${metadata.subject_name} 과제 제출용 문제지입니다.`],
    body_sections: bodySections,
    conclusion: ["이상으로 제출용 문제지 초안을 정리하였다."],
    references
  };
}

function buildTextAssignmentPrompt(metadata, bundle, assignmentType) {
  return [
    '다음 과제는 텍스트 중심 제출 과제다. 제출용 초안을 JSON으로 작성하라.',
    '',
    `과목명: ${metadata.subject_name}`,
    `과제 유형: ${assignmentType}`,
    bundle.assignment_brief ? `과제 요구사항: ${JSON.stringify(bundle.assignment_brief, null, 2)}` : null,
    '',
    '출력 JSON 스키마:',
    '{',
    '  "document_title": "제목",',
    '  "content": ["제출용 본문 문단"],',
    '  "alternatives": ["짧은 대안 문안"],',
    '  "notes": ["제출 전 체크포인트"]',
    '}',
    '',
    '규칙:',
    '- 과제 요구사항에 맞는 자연스러운 학생 작성 문체로 쓴다.',
    '- 수업자료에 근거한 내용을 사용한다.',
    '- JSON만 출력한다.',
    '',
    JSON.stringify({
      notes: bundle.local_note_sources.map((source) => ({ title: source.title, excerpt: source.excerpt })),
      materials: bundle.material_sources.map((source) => ({ title: source.title, summary: source.summary })),
      notices: bundle.notice_sources.map((source) => ({ title: source.title, summary: source.summary }))
    }, null, 2)
  ].filter(Boolean).join('\n');
}

function normalizeTextAssignmentPayload(rawPayload = {}, subjectName = '') {
  return {
    document_title: normalizeText(rawPayload.document_title || `${subjectName} 과제 초안`),
    content: Array.isArray(rawPayload.content) ? rawPayload.content.map((entry) => normalizeText(entry)).filter(Boolean) : [],
    alternatives: Array.isArray(rawPayload.alternatives) ? rawPayload.alternatives.map((entry) => normalizeText(entry)).filter(Boolean) : [],
    notes: Array.isArray(rawPayload.notes) ? rawPayload.notes.map((entry) => normalizeText(entry)).filter(Boolean) : []
  };
}

function buildTextAssignmentDraftStructure(metadata, payload, references) {
  return {
    report_title: payload.document_title,
    introduction: payload.content.slice(0, 1),
    body_sections: [
      {
        heading: '본문',
        paragraphs: payload.content.slice(1),
        subsections: []
      },
      {
        heading: '대안 문안',
        paragraphs: payload.alternatives || [],
        subsections: []
      }
    ],
    conclusion: payload.notes || [],
    references
  };
}

function buildSubmissionChecklist(assignmentBrief = {}, metadata = {}, draft = null) {
  const checks = [];
  if (assignmentBrief.topic_requirement) {
    checks.push({ item: '주제 요구 반영', status: 'check', evidence: assignmentBrief.topic_requirement });
  }
  if (assignmentBrief.length_requirement) {
    checks.push({ item: '분량 요구 반영', status: 'check', evidence: assignmentBrief.length_requirement });
  }
  if (assignmentBrief.format_requirement) {
    checks.push({ item: '형식 요구 반영', status: 'check', evidence: assignmentBrief.format_requirement });
  }
  if (assignmentBrief.method_requirement) {
    checks.push({ item: '제출 방식 확인', status: 'check', evidence: assignmentBrief.method_requirement });
  }
  if (assignmentBrief.scope_requirement) {
    checks.push({ item: '범위 확인', status: 'check', evidence: assignmentBrief.scope_requirement });
  }
  for (const item of assignmentBrief.must_include || []) {
    checks.push({ item: '필수 포함 요소', status: 'check', evidence: item });
  }
  for (const item of assignmentBrief.must_avoid || []) {
    checks.push({ item: '금지 요소 회피', status: 'check', evidence: item });
  }
  for (const item of assignmentBrief.grading_focus || []) {
    checks.push({ item: '채점 포인트 반영', status: 'check', evidence: item });
  }
  if (assignmentBrief.submission_channel) {
    checks.push({ item: '제출 채널 확인', status: 'check', evidence: assignmentBrief.submission_channel });
  }
  for (const caution of (assignmentBrief.cautions || []).slice(0, 3)) {
    checks.push({ item: '유의사항 반영', status: 'check', evidence: caution });
  }
  if (metadata.student_id && metadata.student_name && metadata.professor_name && metadata.submission_date) {
    checks.push({ item: '메타데이터 완비', status: 'pass', evidence: `${metadata.student_id} / ${metadata.student_name} / ${metadata.professor_name} / ${metadata.submission_date}` });
  }
  if (draft?.body_sections?.length) {
    checks.push({ item: '본문 구조 확인', status: 'pass', evidence: `${draft.body_sections.length}개 섹션` });
  }
  return checks;
}

function stripReportCitations(text) {
  return String(text || '')
    .replace(/\([^)]*(주차|강의 노트|강의자료|공지사항)[^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function applyNaturalizationFallback(draft = {}) {
  const softenParagraph = (paragraph) => stripReportCitations(paragraph)
    .replace(/^사회보장기본법을 이해하기 위해서는 /, '사회보장기본법을 이해하려면 ')
    .replace(/^사회복지수급권은 /, '사회복지수급권은 ')
    .replace(/^이러한 관점에서 /, '이 점에서 ')
    .replace(/^즉, /, '결국 ')
    .trim();

  return {
    ...draft,
    introduction: (draft.introduction || []).map(softenParagraph),
    body_sections: (draft.body_sections || []).map((section) => ({
      ...section,
      paragraphs: (section.paragraphs || []).map(softenParagraph),
      subsections: (section.subsections || []).map((subsection) => ({
        ...subsection,
        paragraphs: (subsection.paragraphs || []).map(softenParagraph)
      }))
    })),
    conclusion: (draft.conclusion || []).map(softenParagraph)
  };
}

function buildNaturalizationPrompt(topic, metadata, draft) {
  return [
    '다음 제출용 초안을 학생이 실제로 쓴 것처럼 자연스럽게 다듬어라. JSON만 출력한다.',
    '',
    `과목명: ${metadata.subject_name}`,
    `주제: ${topic.title}`,
    '',
    '규칙:',
    '- 사실, 날짜, 범위, 법조항, 형식을 바꾸지 않는다.',
    '- 메모체 표현(예: "1주차 노트에는")을 본문에서 제거한다.',
    '- 주장 중심 prose로 다듬는다.',
    '- 과도한 AI형 연결문을 줄인다.',
    '- 문단 첫 문장에서 바로 핵심 주장을 제시한다.',
    '- 강의노트/자료 출처명을 문단의 주어처럼 반복하지 않는다.',
    '- 학생이 직접 과제를 쓴 것 같은 자연스러운 서술형 문체를 사용한다.',
    '- 지나치게 선언적이거나 교과서 요약처럼 보이는 문장을 줄인다.',
    '- JSON만 출력한다.',
    '',
    JSON.stringify(draft, null, 2)
  ].join('\n');
}

function buildQuestionSetPrompt(metadata, bundle) {
  return [
    "다음 과제는 객관식 문제 출제형 과제다. 제출용 문제지 초안을 JSON으로 작성하라.",
    "",
    `과목명: ${metadata.subject_name}`,
    bundle.assignment_brief ? `과제 요구사항: ${JSON.stringify(bundle.assignment_brief, null, 2)}` : null,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "document_title": "최종 제목",',
    '  "instructions": ["제출 전 확인용 안내"],',
    '  "questions": [',
    '    { "no": 1, "question": "문항 본문", "options": ["1) ...", "2) ...", "3) ...", "4) ..."], "answer": "2", "rationale": "정답 근거" }',
    "  ]",
    "}",
    "",
    "규칙:",
    "- 과제 공지의 범위와 형식을 반드시 따른다.",
    "- 문제는 수업자료 기반으로만 만든다.",
    "- 정답과 간단한 근거를 함께 제시한다.",
    "- JSON만 출력한다.",
    "",
    JSON.stringify({
      notes: bundle.local_note_sources.map((source) => ({ title: source.title, excerpt: source.excerpt })),
      materials: bundle.material_sources.map((source) => ({ title: source.title, summary: source.summary })),
      notices: bundle.notice_sources.map((source) => ({ title: source.title, summary: source.summary }))
    }, null, 2)
  ].filter(Boolean).join("\n");
}

function normalizeQuestionSetPayload(rawPayload = {}, subjectName = "") {
  const questions = Array.isArray(rawPayload.questions)
    ? rawPayload.questions.map((question, index) => ({
        no: Number(question.no || index + 1),
        question: normalizeText(question.question || ""),
        options: Array.isArray(question.options) ? question.options.map((option) => normalizeText(option)).filter(Boolean) : [],
        answer: normalizeText(question.answer || ""),
        rationale: normalizeText(question.rationale || "")
      }))
    : [];
  return {
    document_title: normalizeText(rawPayload.document_title || `${subjectName} 과제 제출본`),
    instructions: Array.isArray(rawPayload.instructions) ? rawPayload.instructions.map((entry) => normalizeText(entry)).filter(Boolean) : [],
    questions
  };
}

function buildQuestionSetDraftStructure(metadata, questionSet, references, scope = 'questions_with_answers') {
  const bodySections = [
    {
      heading: "문제지",
      paragraphs: [],
      subsections: questionSet.questions.map((question) => ({
        heading: `${question.no}번`,
        paragraphs: [
          question.question,
          question.source_week ? `(출제 범위: ${question.source_week})` : '',
          question.difficulty ? `(난이도: ${question.difficulty})` : '',
          ...question.options,
        ].filter(Boolean)
      }))
    }
  ];

  if (scope !== 'questions_only') {
    bodySections.push({
      heading: scope === 'questions_with_answers' ? '정답표' : '정답 및 해설',
      paragraphs: questionSet.questions.map((question) => {
        const rationale = scope === 'questions_with_answers_and_rationale' && question.rationale
          ? ` — ${question.rationale}`
          : '';
        return `${question.no}번 정답: ${question.answer}${rationale}`;
      }),
      subsections: []
    });
  }

  return {
    report_title: questionSet.document_title,
    introduction: questionSet.instructions.length ? questionSet.instructions : [`${metadata.subject_name} 과제 제출용 문제지입니다.`],
    body_sections: bodySections,
    conclusion: ["이상으로 제출용 문제지 초안을 정리하였다."],
    references
  };
}

function formatNoteReference(source) {
  return `${source.subject_name || source.subject_id || "AutoLecture"}. (${new Date().getFullYear()}). ${source.week_no || "?"}주차 ${source.lecture_no || "?"}강 학습 노트 [강의 노트]. AutoLecture 로컬 아카이브.`;
}

function formatMaterialReference(source) {
  return `${source.author || source.subject_name || "강의자료"}. (${source.date || "n.d."}). ${source.title} [강의자료]. ${source.subject_name || source.subject_id || "AutoLecture"}.`;
}

function formatNoticeReference(source) {
  return `${source.author || source.subject_name || "공지"}. (${source.date || "n.d."}). ${source.title} [공지사항]. ${source.subject_name || source.subject_id || "AutoLecture"}.`;
}

function formatWebReference(source) {
  return `${source.title || source.url}. (${(source.fetched_at || "").slice(0, 10) || "n.d."}). ${source.url}.`;
}

function buildReferenceList(bundle) {
  const references = [];
  for (const source of bundle.local_note_sources || []) {
    references.push({ source_id: source.source_id, source_type: source.source_type, citation: formatNoteReference({ ...source, subject_name: bundle.subject_name }) });
  }
  for (const source of bundle.material_sources || []) {
    references.push({ source_id: source.source_id, source_type: source.source_type, citation: formatMaterialReference(source) });
  }
  for (const source of bundle.notice_sources || []) {
    references.push({ source_id: source.source_id, source_type: source.source_type, citation: formatNoticeReference({ ...source, subject_name: bundle.subject_name }) });
  }
  for (const source of bundle.web_sources || []) {
    references.push({ source_id: source.source_id, source_type: source.source_type, citation: formatWebReference(source) });
  }
  return references;
}

function normalizeDraftPayload(rawDraft, topic) {
  return {
    report_title: normalizeText(rawDraft.report_title || topic.title || "레포트 초안"),
    introduction: Array.isArray(rawDraft.introduction) ? rawDraft.introduction.map((entry) => normalizeText(entry)).filter(Boolean) : [],
    body_sections: Array.isArray(rawDraft.body_sections) ? rawDraft.body_sections.map((section) => ({
      heading: normalizeText(section.heading || "본론 섹션"),
      paragraphs: Array.isArray(section.paragraphs) ? section.paragraphs.map((entry) => normalizeText(entry)).filter(Boolean) : [],
      subsections: Array.isArray(section.subsections) ? section.subsections.map((subsection) => ({
        heading: normalizeText(subsection.heading || "세부 항목"),
        paragraphs: Array.isArray(subsection.paragraphs) ? subsection.paragraphs.map((entry) => normalizeText(entry)).filter(Boolean) : []
      })) : []
    })) : [],
    conclusion: Array.isArray(rawDraft.conclusion) ? rawDraft.conclusion.map((entry) => normalizeText(entry)).filter(Boolean) : []
  };
}

function buildDraftMarkdown(metadata, topic, draft, references, checklist = []) {
  const lines = [
    `# ${draft.report_title}`,
    "",
    `- 과목: ${metadata.subject_name}`,
    `- 주제: ${topic.title}`,
    `- 학번: ${metadata.student_id}`,
    `- 이름: ${metadata.student_name}`,
    `- 제출일: ${metadata.submission_date}`,
    `- 교수명: ${metadata.professor_name}`,
    "",
    "## 서론"
  ];
  for (const paragraph of draft.introduction || []) {
    lines.push(paragraph, "");
  }
  lines.push("## 본론", "");
  for (const section of draft.body_sections || []) {
    lines.push(`### ${section.heading}`, "");
    for (const paragraph of section.paragraphs || []) {
      lines.push(paragraph, "");
    }
    for (const subsection of section.subsections || []) {
      lines.push(`#### ${subsection.heading}`, "");
      for (const paragraph of subsection.paragraphs || []) {
        lines.push(paragraph, "");
      }
    }
  }
  lines.push("## 결론", "");
  for (const paragraph of draft.conclusion || []) {
    lines.push(paragraph, "");
  }
  lines.push("## 참고문헌", "");
  for (const reference of references) {
    lines.push(`- ${reference.citation}`);
  }
  if (checklist.length) {
    lines.push('', '## 제출 체크리스트', '');
    for (const item of checklist) {
      lines.push(`- ${item.item}: ${item.evidence}`);
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

function validateRequiredMetadata(metadata = {}) {
  const requiredFields = [
    ["subject_id", metadata.subject_id],
    ["subject_name", metadata.subject_name],
    ["student_id", metadata.student_id],
    ["student_name", metadata.student_name],
    ["professor_name", metadata.professor_name],
    ["submission_date", metadata.submission_date]
  ];
  return requiredFields.filter(([, value]) => !normalizeText(value)).map(([field]) => field);
}

function buildSampleMetadata(subjectContext, topic) {
  return {
    subject_id: subjectContext.id,
    subject_name: subjectContext.name,
    topic_title: topic.title,
    school_name: getReportConfig().default_school_name || "숭실사이버대학교",
    student_id: "20260000",
    student_name: "홍길동",
    professor_name: "홍길동 교수",
    submission_date: new Date().toISOString().slice(0, 10)
  };
}

async function generateReportDraft(options = {}) {
  const subjectId = String(options.subjectId || "").trim();
  if (!subjectId) {
    throw new Error("subjectId is required.");
  }

  const assignmentBrief = options.assignmentBrief || null;
  const subjectContext = { id: subjectId, ...getSubjectContext(subjectId) };

  if ((assignmentBrief?.assignment_type || '') === 'question_set') {
    const runId = options.runId || buildRunId(subjectId, assignmentBrief.notice_id || assignmentBrief.notice_title || 'question-set');
    const paths = buildRunPaths(subjectId, runId);
    const syntheticTopic = {
      topic_id: `question-set-${subjectId}`,
      title: assignmentBrief.notice_title || `${subjectContext.name} 과제`,
      subject_id: subjectId,
      subject_name: subjectContext.name,
      rationale: assignmentBrief.source_excerpt || assignmentBrief.method_requirement || `${subjectContext.name} 과제 요구사항 기반 문항 생성`,
      keywords: [],
      source_refs: []
    };
    const researchResult = await buildResearchBundle({
      subjectId,
      topic: syntheticTopic,
      runId,
      webUrls: options.webUrls || [],
      assignmentBrief
    });

    let metadata = {
      subject_id: subjectId,
      subject_name: subjectContext.name,
      topic_title: syntheticTopic.title,
      school_name: options.metadata?.school_name || getReportConfig().default_school_name || "숭실사이버대학교",
      student_id: options.metadata?.student_id || "",
      student_name: options.metadata?.student_name || "",
      professor_name: options.metadata?.professor_name || "",
      submission_date: options.metadata?.submission_date || ""
    };
    if (options.useSampleMetadata === true) {
      metadata = buildSampleMetadata(subjectContext, syntheticTopic);
    }
    const resolvedQuestionMetadata = await resolveMetadataDefaults({ subjectId, subjectName: subjectContext.name, metadata });
    metadata = { ...resolvedQuestionMetadata.metadata, topic_title: syntheticTopic.title };

    const questionSetPrompt = buildQuestionSetPrompt(metadata, researchResult.bundle);
    const response = await noteGenerator.callOpenClaw(questionSetPrompt, `autolecture-question-set:${subjectId}:${assignmentBrief.notice_id || 'notice'}`);
    const questionSet = normalizeQuestionSetPayload(JSON.parse(extractJsonObject(response)), subjectContext.name);
    const references = buildReferenceList(researchResult.bundle);
    const draft = buildQuestionSetDraftStructure(metadata, questionSet, references, assignmentBrief.question_set_scope || 'questions_with_answers');
    const submission_checklist = buildSubmissionChecklist(assignmentBrief, metadata, draft);
    const markdown = buildDraftMarkdown(metadata, syntheticTopic, draft, references, submission_checklist);
    const outputBase = buildOutputFilenameBase(metadata, questionSet.document_title || syntheticTopic.title, '문항출제형');
    const draftJsonPath = path.join(paths.draftRoot, `${outputBase}.json`);
    const draftMarkdownPath = path.join(paths.draftRoot, `${outputBase}.md`);
    const docxPath = path.join(paths.draftRoot, `${outputBase}.docx`);

    const payload = {
      run_id: runId,
      metadata,
      assignment_brief: assignmentBrief,
      topic: syntheticTopic,
      plan: {
        goal: assignmentBrief.method_requirement || `${subjectContext.name} 과제 제출용 문제지 작성`,
        document_type: 'question_set',
        sections: ['문제지', '정답표'],
        research_tasks: ['강의 노트와 강의자료에서 출제 범위를 확인'],
        verification_plan: ['문항 수, 정답, 범위, 제출 형식을 공지 기준으로 재확인'],
        writing_notes: assignmentBrief.cautions || []
      },
      report_title: questionSet.document_title,
      outline: { body_sections: draft.body_sections },
      draft,
      submission_checklist,
      references,
      research_bundle_path: toRelativeProjectPath(researchResult.paths.researchBundlePath)
    };

    await writeJson(draftJsonPath, payload);
    await fs.mkdir(path.dirname(draftMarkdownPath), { recursive: true });
    await fs.writeFile(draftMarkdownPath, markdown, 'utf8');
    await writeReportDocx({ ...payload, metadata, draft, references }, docxPath);

    let hwpxPath = null;
    if (options.outputFormat === 'hwpx') {
      const skillDir = path.resolve(process.env.HOME || '', '.agents', 'skills', 'hwpx-pro');
      const scriptPath = path.join(skillDir, 'scripts', 'create_document.py');
      const outputPath = path.join(paths.draftRoot, `${outputBase}.hwpx`);
      const inputPath = path.join(paths.draftRoot, `${outputBase}_hwpx_input.md`);
      await fs.writeFile(inputPath, markdown, 'utf8');
      await execFileAsync(path.resolve(projectRoot, '.venv', 'bin', 'python3'), [scriptPath, '--input', inputPath, '--output', outputPath, '--format', 'md'], { cwd: projectRoot, maxBuffer: 20 * 1024 * 1024 });
      hwpxPath = toRelativeProjectPath(outputPath);
    }

    await writeRunState(paths, {
      status: options.draftMode === 'telegram' && options.sendTelegram !== true ? 'awaiting_send_approval' : 'draft_ready',
      subject_id: subjectId,
      topic_id: syntheticTopic.topic_id,
      docx_path: toRelativeProjectPath(docxPath),
      markdown_path: toRelativeProjectPath(draftMarkdownPath),
      draft_json_path: toRelativeProjectPath(draftJsonPath)
    });

    return {
      ok: true,
      run_id: runId,
      metadata,
      topic: syntheticTopic,
      outline: payload.outline,
      references,
      submission_checklist,
      draft_path: toRelativeProjectPath(draftJsonPath),
      markdown_path: toRelativeProjectPath(draftMarkdownPath),
      docx_path: toRelativeProjectPath(docxPath),
      hwpx_path: hwpxPath,
      research_bundle_path: toRelativeProjectPath(researchResult.paths.researchBundlePath),
      awaiting_send_approval: options.draftMode === 'telegram' && options.sendTelegram !== true
    };
  }

  if (['board_post', 'board_reply', 'participation_response', 'generic_document', 'document'].includes(assignmentBrief?.assignment_type || '')) {
    const runId = options.runId || buildRunId(subjectId, assignmentBrief.notice_id || assignmentBrief.notice_title || 'document');
    const paths = buildRunPaths(subjectId, runId);
    const syntheticTopic = {
      topic_id: `document-${subjectId}`,
      title: assignmentBrief.notice_title || `${subjectContext.name} 과제`,
      subject_id: subjectId,
      subject_name: subjectContext.name,
      rationale: assignmentBrief.source_excerpt || assignmentBrief.method_requirement || `${subjectContext.name} 과제 요구사항 기반 문서 작성`,
      keywords: [],
      source_refs: []
    };
    const researchResult = await buildResearchBundle({
      subjectId,
      topic: syntheticTopic,
      runId,
      webUrls: options.webUrls || [],
      assignmentBrief
    });
    let metadata = {
      subject_id: subjectId,
      subject_name: subjectContext.name,
      topic_title: syntheticTopic.title,
      school_name: options.metadata?.school_name || getReportConfig().default_school_name || '숭실사이버대학교',
      student_id: options.metadata?.student_id || '',
      student_name: options.metadata?.student_name || '',
      professor_name: options.metadata?.professor_name || '',
      submission_date: options.metadata?.submission_date || ''
    };
    if (options.useSampleMetadata === true) {
      metadata = buildSampleMetadata(subjectContext, syntheticTopic);
    }
    const resolvedMetadata = await resolveMetadataDefaults({ subjectId, subjectName: subjectContext.name, metadata });
    metadata = { ...resolvedMetadata.metadata, topic_title: syntheticTopic.title };
    const response = await noteGenerator.callOpenClaw(buildTextAssignmentPrompt(metadata, researchResult.bundle, assignmentBrief.assignment_type), `autolecture-document:${subjectId}:${assignmentBrief.notice_id || 'notice'}`);
    const textAssignment = normalizeTextAssignmentPayload(JSON.parse(extractJsonObject(response)), subjectContext.name);
    const references = buildReferenceList(researchResult.bundle);
    const draft = buildTextAssignmentDraftStructure(metadata, textAssignment, references);
    const submission_checklist = buildSubmissionChecklist(assignmentBrief, metadata, draft);
    const markdown = buildDraftMarkdown(metadata, syntheticTopic, draft, references, submission_checklist);
    const outputBase = buildOutputFilenameBase(metadata, textAssignment.document_title || syntheticTopic.title, assignmentBrief.assignment_type);
    const draftJsonPath = path.join(paths.draftRoot, `${outputBase}.json`);
    const draftMarkdownPath = path.join(paths.draftRoot, `${outputBase}.md`);
    const payload = {
      run_id: runId,
      metadata,
      assignment_brief: assignmentBrief,
      topic: syntheticTopic,
      plan: {
        goal: assignmentBrief.method_requirement || `${subjectContext.name} 문서 과제 작성`,
        document_type: assignmentBrief.assignment_type,
        sections: ['본문'],
        research_tasks: ['강의 노트, 강의자료, 공지 첨부를 검토'],
        verification_plan: ['요구사항, 형식, 마감, 제출 채널 재확인'],
        writing_notes: assignmentBrief.cautions || []
      },
      report_title: textAssignment.document_title,
      outline: { body_sections: draft.body_sections },
      draft,
      submission_checklist,
      references,
      research_bundle_path: toRelativeProjectPath(researchResult.paths.researchBundlePath)
    };
    await writeJson(draftJsonPath, payload);
    await fs.mkdir(path.dirname(draftMarkdownPath), { recursive: true });
    await fs.writeFile(draftMarkdownPath, markdown, 'utf8');
    return {
      ok: true,
      run_id: runId,
      metadata,
      topic: syntheticTopic,
      outline: payload.outline,
      references,
      submission_checklist,
      draft_path: toRelativeProjectPath(draftJsonPath),
      markdown_path: toRelativeProjectPath(draftMarkdownPath),
      docx_path: null,
      hwpx_path: null,
      research_bundle_path: toRelativeProjectPath(researchResult.paths.researchBundlePath),
      awaiting_send_approval: false
    };
  }

  const topicSelection = options.topic || null;
  if (!topicSelection) {
    const candidatesResult = await generateTopicCandidates({ subjectId, limit: options.topicLimit });
    return {
      ok: false,
      selection_required: true,
      subject_id: subjectId,
      subject_name: candidatesResult.subject_name,
      topic_candidates: candidatesResult.candidates,
      topic_cache_path: toRelativeProjectPath(buildTopicCachePath(subjectId))
    };
  }
  const runId = options.runId || buildRunId(subjectId, topicSelection.topic_id || topicSelection.title);
  const paths = buildRunPaths(subjectId, runId);
  const researchResult = await buildResearchBundle({
    subjectId,
    topic: topicSelection,
    runId,
    webUrls: options.webUrls || [],
    assignmentBrief
  });

  let metadata = {
    subject_id: subjectId,
    subject_name: subjectContext.name,
    topic_title: topicSelection.title,
    school_name: options.metadata?.school_name || getReportConfig().default_school_name || "숭실사이버대학교",
    student_id: options.metadata?.student_id || "",
    student_name: options.metadata?.student_name || "",
    professor_name: options.metadata?.professor_name || "",
    submission_date: options.metadata?.submission_date || ""
  };

  if (options.useSampleMetadata === true) {
    metadata = buildSampleMetadata(subjectContext, topicSelection);
  }

  const resolvedMetadata = await resolveMetadataDefaults({ subjectId, subjectName: subjectContext.name, metadata });
  metadata = { ...resolvedMetadata.metadata, topic_title: topicSelection.title };

  const missingFields = validateRequiredMetadata(metadata);
  if (missingFields.length) {
    await writeRunState(paths, {
      status: "awaiting_metadata",
      subject_id: subjectId,
      topic_id: topicSelection.topic_id,
      missing_fields: missingFields,
      research_bundle_path: toRelativeProjectPath(researchResult.paths.researchBundlePath)
    });
    return {
      ok: false,
      metadata_required: true,
      missing_fields: missingFields,
      run_id: runId,
      topic: topicSelection,
      research_bundle_path: toRelativeProjectPath(researchResult.paths.researchBundlePath)
    };
  }

  const references = buildReferenceList(researchResult.bundle);
  let plan;
  try {
    const planPrompt = buildAssignmentPlanPrompt(topicSelection, metadata, researchResult.bundle);
    const planResponse = await noteGenerator.callOpenClaw(planPrompt, `autolecture-report-plan:${subjectId}:${topicSelection.topic_id}`);
    plan = JSON.parse(extractJsonObject(planResponse));
  } catch (error) {
    plan = {
      goal: assignmentBrief?.topic_requirement || topicSelection.rationale,
      document_type: assignmentBrief?.assignment_type || "report",
      sections: ["서론", "본론", "결론"],
      research_tasks: ["강의 노트, 강의자료, 공지 첨부를 교차 검토"],
      verification_plan: ["날짜, 범위, 법 조항, 분량, 파일 형식을 공지/첨부 기준으로 재확인"],
      writing_notes: assignmentBrief?.cautions || []
    };
  }
  const outlinePrompt = buildOutlinePrompt(topicSelection, metadata, researchResult.bundle);
  const outlineResponse = await noteGenerator.callOpenClaw(outlinePrompt, `autolecture-report-outline:${subjectId}:${topicSelection.topic_id}`);
  const outline = JSON.parse(extractJsonObject(outlineResponse));
  const draftPrompt = buildDraftPrompt(topicSelection, metadata, researchResult.bundle, plan, outline, references);
  const draftResponse = await noteGenerator.callOpenClaw(draftPrompt, `autolecture-report-draft:${subjectId}:${topicSelection.topic_id}`);
  let draft = normalizeDraftPayload(JSON.parse(extractJsonObject(draftResponse)), topicSelection);
  try {
    const naturalizedResponse = await noteGenerator.callOpenClaw(buildNaturalizationPrompt(topicSelection, metadata, draft), `autolecture-report-naturalize:${subjectId}:${topicSelection.topic_id}`);
    draft = normalizeDraftPayload(JSON.parse(extractJsonObject(naturalizedResponse)), topicSelection);
  } catch (error) {
    draft = applyNaturalizationFallback(draft);
  }
  const submission_checklist = buildSubmissionChecklist(assignmentBrief || {}, metadata, draft);
  const markdown = buildDraftMarkdown(metadata, topicSelection, draft, references, submission_checklist);
  const outputBase = buildOutputFilenameBase(metadata, draft.report_title || topicSelection.title, '레포트');
  const draftJsonPath = path.join(paths.draftRoot, `${outputBase}.json`);
  const draftMarkdownPath = path.join(paths.draftRoot, `${outputBase}.md`);
  const docxPath = path.join(paths.draftRoot, `${outputBase}.docx`);

  const payload = {
    run_id: runId,
    metadata,
    assignment_brief: assignmentBrief,
    topic: topicSelection,
    plan,
    report_title: draft.report_title,
    outline,
    draft,
    submission_checklist,
    references,
    research_bundle_path: toRelativeProjectPath(researchResult.paths.researchBundlePath)
  };

  await writeJson(draftJsonPath, payload);
  await fs.mkdir(path.dirname(draftMarkdownPath), { recursive: true });
  await fs.writeFile(draftMarkdownPath, markdown, "utf8");
  await writeReportDocx({ ...payload, metadata, draft, references }, docxPath);

  let hwpxPath = null;
  if (options.outputFormat === "hwpx") {
    const skillDir = path.resolve(process.env.HOME || "", ".agents", "skills", "hwpx-pro");
    const scriptPath = path.join(skillDir, "scripts", "create_document.py");
    const outputPath = path.join(paths.draftRoot, `${outputBase}.hwpx`);
    const inputPath = path.join(paths.draftRoot, `${outputBase}_hwpx_input.md`);
    await fs.writeFile(inputPath, markdown, "utf8");
    await execFileAsync(path.resolve(projectRoot, ".venv", "bin", "python3"), [scriptPath, "--input", inputPath, "--output", outputPath, "--format", "md"], { cwd: projectRoot, maxBuffer: 20 * 1024 * 1024 });
    hwpxPath = toRelativeProjectPath(outputPath);
  }
  await writeRunState(paths, {
    status: options.draftMode === "telegram" && options.sendTelegram !== true ? "awaiting_send_approval" : "draft_ready",
    subject_id: subjectId,
    topic_id: topicSelection.topic_id,
    docx_path: toRelativeProjectPath(docxPath),
    markdown_path: toRelativeProjectPath(draftMarkdownPath),
    draft_json_path: toRelativeProjectPath(draftJsonPath)
  });

  return {
    ok: true,
    run_id: runId,
    metadata,
    topic: topicSelection,
    outline,
    references,
    submission_checklist,
    draft_path: toRelativeProjectPath(draftJsonPath),
    markdown_path: toRelativeProjectPath(draftMarkdownPath),
    docx_path: toRelativeProjectPath(docxPath),
    hwpx_path: hwpxPath,
    research_bundle_path: toRelativeProjectPath(paths.researchBundlePath),
    awaiting_send_approval: options.draftMode === "telegram" && options.sendTelegram !== true
  };
}

async function sendReportDocument(options = {}) {
  const docxPath = resolveProjectPath(options.docxPath || options.filePath || "");
  if (!docxPath || !(await pathExists(docxPath))) {
    throw new Error(`Report DOCX file was not found: ${docxPath}`);
  }
  const caption = normalizeText(options.caption || `${options.subjectName || "과목"} / ${options.topicTitle || path.basename(docxPath)} / ${new Date().toLocaleString("ko-KR")}`);
  const result = await telegram.sendDocument(docxPath, {
    caption,
    dryRun: options.dryRun === true,
    parse_mode: "HTML"
  });
  if (options.sendResultPath) {
    await writeJson(resolveProjectPath(options.sendResultPath), {
      sent_at: new Date().toISOString(),
      caption,
      dry_run: options.dryRun === true,
      result
    });
  }
  return result;
}

module.exports = {
  buildResearchBundle,
  buildAssignmentBrief,
  describeAssignmentSubject,
  listReportableSubjects,
  resolveMetadataDefaults,
  generateReportDraft,
  generateTopicCandidates,
  getReportConfig,
  sendReportDocument,
  toRelativeProjectPath,
  validateRequiredMetadata,
  buildRunPaths,
  buildSampleMetadata
};
