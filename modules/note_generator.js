const fs = require("fs/promises");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

const settings = require(path.join(__dirname, "..", "config", "settings.json"));
const subjectContexts = require(path.join(__dirname, "..", "config", "subject_context.json"));

const projectRoot = path.resolve(__dirname, "..");
const notePromptPath = path.join(projectRoot, settings.llm.note_generation_prompt_path);

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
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

function extractAgentText(payload) {
  const candidates = [
    payload?.payloads,
    payload?.result?.payloads,
    payload?.data?.payloads
  ];

  for (const entries of candidates) {
    const texts = entries
      ?.map((entry) => normalizeText(entry?.text))
      .filter(Boolean);
    if (texts?.length) {
      return texts.join("\n\n");
    }
  }

  if (typeof payload?.text === "string") {
    return normalizeText(payload.text);
  }

  return "";
}

function extractJsonBlock(text) {
  const fenced = text.match(/```json\s*([\s\S]*?)```/i);
  if (fenced) {
    return fenced[1].trim();
  }

  const objectMatch = text.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    return objectMatch[0];
  }

  throw new Error("Could not extract JSON from OpenClaw response");
}

async function callOpenClaw(prompt, sessionId, options = {}) {
  const timeoutMs = Number(options.timeoutMs || 600000);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { stdout } = await execFileAsync("openclaw", [
        "agent",
        "--agent",
        "main",
        "--json",
        "--session-id",
        sessionId,
        "--message",
        prompt
      ], {
        cwd: projectRoot,
        maxBuffer: 20 * 1024 * 1024,
        timeout: timeoutMs
      });

      const startIndex = stdout.indexOf("{");
      if (startIndex === -1) {
        throw new Error("OpenClaw did not return JSON output");
      }

      const payload = JSON.parse(stdout.slice(startIndex));
      const text = extractAgentText(payload);
      if (!text) {
        throw new Error("OpenClaw returned an empty text payload");
      }
      return text;
    } catch (error) {
      lastError = error;
      if (attempt === 3) {
        break;
      }
    }
  }

  throw lastError;
}

function cleanSegmentText(text) {
  let next = normalizeText(text);
  next = next.replace(/^(자|음|어|저기|그|그러니까|이제|여러분)+\s+/g, "");
  next = next.replace(/\b(음+|어+|아+|그+|저기)\b/g, "");
  next = next.replace(/\s{2,}/g, " ");
  return normalizeText(next);
}

function preprocessTranscript(transcript) {
  const cleanedSegments = [];
  let previousText = "";
  let currentTopic = null;
  const topics = [];

  for (const segment of transcript.segments || []) {
    const cleanedText = cleanSegmentText(segment.text);
    if (!cleanedText || cleanedText === previousText) {
      continue;
    }

    previousText = cleanedText;
    const cleanedSegment = {
      start: segment.start,
      end: segment.end,
      text: cleanedText
    };
    cleanedSegments.push(cleanedSegment);

    const startsNewTopic = !currentTopic
      || cleanedSegment.start - currentTopic.end >= 15
      || /^(먼저|다음으로|이어서|정리하면|마지막으로|결론적으로)/.test(cleanedText);

    if (startsNewTopic) {
      currentTopic = {
        start: cleanedSegment.start,
        end: cleanedSegment.end,
        texts: [cleanedText]
      };
      topics.push(currentTopic);
    } else {
      currentTopic.end = cleanedSegment.end;
      currentTopic.texts.push(cleanedText);
    }
  }

  return {
    cleaned_segments: cleanedSegments,
    cleaned_text: cleanedSegments.map((segment) => segment.text).join("\n"),
    topics: topics.map((topic, index) => ({
      index: index + 1,
      start: topic.start,
      end: topic.end,
      summary: topic.texts.slice(0, 3).join(" ")
    }))
  };
}

function buildStructurePrompt(metadata, subjectContext, preprocessed) {
  return [
    "다음 강의 전사 텍스트를 분석하고 JSON만 출력해라.",
    "",
    `과목: ${subjectContext.name}`,
    `분야: ${subjectContext.field}`,
    `강의: ${metadata.week}주차 ${metadata.lecture}강`,
    `핵심 주제 후보: ${subjectContext.key_themes.join(", ")}`,
    `노트 포커스: ${subjectContext.note_focus}`,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "lecture_topic": "1줄",',
    '  "sections": [{"title": "섹션 제목", "start": 0.0}],',
    '  "terms": ["전문용어"],',
    '  "assessment_mentions": ["시험/과제 관련 언급"],',
    '  "emphasis_points": ["강조 지점"],',
    '  "links_to_previous_week": ["이전 주차 연결점"],',
    '  "practice_examples": ["실무 사례/예시"]',
    "}",
    "",
    "전처리 토픽 힌트:",
    JSON.stringify(preprocessed.topics, null, 2),
    "",
    "전처리 텍스트:",
    preprocessed.cleaned_text
  ].join("\n");
}

function buildNotePrompt(template, metadata, subjectContext, structure, preprocessed, extraInstruction = "") {
  return [
    template,
    "",
    "## 강의 메타데이터",
    `- 과목명: ${subjectContext.name}`,
    `- 분야: ${subjectContext.field}`,
    `- 주차: ${metadata.week}`,
    `- 강의번호: ${metadata.lecture}`,
    `- 노트 포커스: ${subjectContext.note_focus}`,
    `- 핵심 테마: ${subjectContext.key_themes.join(", ")}`,
    "",
    "## 구조 분석 결과",
    JSON.stringify(structure, null, 2),
    "",
    "## 추가 지시",
    "- 사회복지학 맥락의 전문 용어를 정확히 사용한다.",
    "- 교수가 반복하거나 중요하다고 말한 내용을 별도 강조 표시한다.",
    "- 이전 주차와의 연관성이 언급되면 반드시 기록한다.",
    "- 실무 사례나 예시가 나오면 '실무 사례' 소제목으로 분리한다.",
    extraInstruction ? `- 보완 지시: ${extraInstruction}` : "- 보완 지시: 없음",
    "",
    "## 전처리 텍스트",
    preprocessed.cleaned_text,
    "",
    "마크다운만 출력해라."
  ].join("\n");
}

function buildNoticeStructurePrompt(notice, subjectContext) {
  return [
    "이 대학 강의 공지사항을 분석하여 가독성 좋게 가공해라.",
    "",
    `원문: ${notice.content || ""}`,
    `과목명: ${subjectContext?.name || notice.subject_name || notice.subject_id || "미상"}`,
    `게시일: ${notice.date || "미상"}`,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "summary_title": "📌 제목 (가공)",',
    '  "category": "일반공지|과제안내|시험안내|참여수업|휴강보강|기타",',
    '  "importance": "important|general",',
    '  "importance_label": "🔴 중요(학점 관련)|🟡 일반",',
    '  "overview": "핵심 내용 2~3줄 요약",',
    '  "schedule_summary": "일정 요약 또는 없음",',
    '  "required_action_summary": "필요 조치 요약 또는 없음",',
    '  "schedule_items": ["날짜/시간/장소 정보"],',
    '  "required_actions": ["학생이 해야 할 일"],',
    '  "key_points": ["핵심 항목"],',
    '  "smart_alert": "텔레그램용 1~2문장 스마트 알림"',
    "}",
    "",
    "규칙:",
    "- 중요 기준은 시험, 퀴즈, 참여수업, 레포트, 과제, 출결 등 학점 관련 내용이다.",
    "- 없는 정보는 억지로 만들지 말고 빈 배열 또는 '없음'으로 정리한다.",
    "- 일정은 날짜, 시간, 장소가 있으면 최대한 구조화해서 적는다.",
    "- smart_alert는 학생이 바로 이해할 수 있도록 짧고 명확하게 작성한다.",
    "- JSON만 출력해라. 설명 문장은 금지한다."
  ].join("\n");
}

function normalizeNoticeCategory(category) {
  const value = String(category || "").trim();
  const allowed = new Set(["일반공지", "과제안내", "시험안내", "참여수업", "휴강보강", "기타"]);
  return allowed.has(value) ? value : "기타";
}

function normalizeImportance(processed) {
  const value = String(processed.importance || "").trim();
  if (value === "important") {
    return {
      importance: "important",
      label: "🔴 중요(학점 관련)"
    };
  }
  return {
    importance: "general",
    label: "🟡 일반"
  };
}

const IMPORTANT_KEYWORDS = [
  "시험", "중간고사", "기말고사", "퀴즈",
  "참여수업", "실시간", "출석",
  "레포트", "과제", "제출", "마감",
  "성적", "학점", "평가"
];

function detectImportanceByKeyword(noticeText, noticeTitle) {
  const combined = `${String(noticeTitle || "")} ${String(noticeText || "")}`;
  const matchedKeywords = IMPORTANT_KEYWORDS.filter((keyword) => combined.includes(keyword));
  return {
    isImportant: matchedKeywords.length > 0,
    matchedKeywords
  };
}

function mergeImportance(llmResult, keywordResult) {
  if (llmResult.importance === "important" || keywordResult.isImportant) {
    return {
      importance: "important",
      source: llmResult.importance === "important" ? "llm" : "keyword"
    };
  }
  return {
    importance: "general",
    source: "llm"
  };
}

function buildNoticeKeywordFallback(notice, error) {
  const keywordImportance = detectImportanceByKeyword(notice.content, notice.title);
  const importance = keywordImportance.isImportant ? "important" : "general";
  const label = normalizeImportance({ importance }).label;

  return {
    processed: {
      summary_title: notice.title || "공지 가공 노트",
      category: "기타",
      importance,
      importance_label: label,
      overview: normalizeText(notice.content || notice.title || "") || "없음",
      schedule_summary: "없음",
      required_action_summary: keywordImportance.isImportant ? "원문 공지를 확인해 필요한 조치를 직접 점검하세요." : "없음",
      schedule_items: [],
      required_actions: [],
      key_points: [],
      smart_alert: notice.title || `${notice.subject_name || "공지"}: 새 공지`
    },
    importanceSource: "keyword-fallback",
    matchedImportanceKeywords: keywordImportance.matchedKeywords,
    fallbackError: error?.message || null
  };
}

function renderNoticeMarkdown(notice, processed) {
  const category = normalizeNoticeCategory(processed.category);
  const importance = normalizeImportance(processed);
  const overview = String(processed.overview || "없음").trim();
  const scheduleSummary = String(processed.schedule_summary || "없음").trim();
  const requiredActionSummary = String(processed.required_action_summary || "없음").trim();
  const sections = [
    `# ${processed.summary_title || notice.title || "공지 가공 노트"}`,
    "",
    `- 카테고리: ${category}`,
    `- 중요도: ${importance.label}`,
    `- 게시일: ${notice.date || "-"}`,
    `- 핵심 내용: ${overview}`,
    `- 일정: ${scheduleSummary}`,
    `- 필요 조치: ${requiredActionSummary}`,
    "",
    "## 핵심 내용"
  ];

  if (Array.isArray(processed.key_points) && processed.key_points.length) {
    for (const point of processed.key_points) {
      sections.push(`- ${point}`);
    }
  } else {
    sections.push("- 없음");
  }

  sections.push("", "## 해야 할 일");
  if (Array.isArray(processed.required_actions) && processed.required_actions.length) {
    for (const action of processed.required_actions) {
      sections.push(`- ${action}`);
    }
  } else {
    sections.push("- 없음");
  }

  sections.push("", "## 일정 체크");
  if (Array.isArray(processed.schedule_items) && processed.schedule_items.length) {
    for (const item of processed.schedule_items) {
      sections.push(`- ${item}`);
    }
  } else {
    sections.push("- 없음");
  }

  sections.push("", "## 원문 메타데이터", `- 과목: ${notice.subject_name || notice.subject_id || "미상"}`, `- 등록일: ${notice.date || "-"}`, `- 작성자: ${notice.author || "-"}`, `- 공지 ID: ${notice.notice_id || "-"}`);

  if (notice.url) {
    sections.push(`- 원문 링크: ${notice.url}`);
  }

  sections.push("", "<원문 접기>", notice.content || "", "</원문 접기>");

  return `${sections.join("\n").trim()}\n`;
}

function buildToc() {
  return [
    "## 목차",
    "- [강의 개요](#강의-개요)",
    "- [핵심 개념](#핵심-개념)",
    "- [세부 내용 정리](#세부-내용-정리)",
    "- [중요 용어](#중요-용어)",
    "- [시험 대비 포인트](#시험-대비-포인트)",
    "- [한 줄 요약](#한-줄-요약)"
  ].join("\n");
}

function normalizeMarkdown(markdown) {
  let next = markdown.replace(/\r\n/g, "\n").trim();
  next = next.replace(/\s+---\s+/g, "\n\n---\n\n");
  next = next.replace(/\s+(##\s+)/g, "\n\n$1");
  next = next.replace(/\s+(###\s+)/g, "\n\n$1");
  next = next.replace(/\s+(####\s+)/g, "\n\n$1");
  next = next.replace(/(##\s+[^\n]+)\s+-\s+/g, "$1\n\n- ");
  next = next.replace(/(###\s+[^\n]+)\s+-\s+/g, "$1\n\n- ");
  next = next.replace(/\s+>\s+/g, "\n\n> ");
  next = next.replace(/\s+-\s+\*\*/g, "\n- **");
  next = next.replace(/\s+-\s+/g, "\n- ");
  next = next.replace(/\n{3,}/g, "\n\n");
  return `${next.trim()}\n`;
}

function postProcessMarkdown(markdown, metadata, subjectContext) {
  const header = [
    `# ${subjectContext.name} ${String(metadata.week).padStart(2, "0")}주차 ${metadata.lecture}강 학습 노트`,
    "",
    `- 분야: ${subjectContext.field}`,
    `- 노트 포커스: ${subjectContext.note_focus}`,
    "",
    buildToc(),
    ""
  ].join("\n");

  return `${header}\n${normalizeMarkdown(markdown)}`;
}

function validateMarkdown(markdown) {
  const issues = [];
  const requiredSections = [
    "강의 개요",
    "핵심 개념",
    "세부 내용 정리",
    "중요 용어",
    "시험 대비 포인트",
    "한 줄 요약"
  ];

  if (markdown.length < 1500) {
    issues.push("1500자 미만");
  }
  for (const section of requiredSections) {
    if (!markdown.includes(section)) {
      issues.push(`필수 섹션 누락: ${section}`);
    }
  }
  if (!/^##\s+1\.\s+강의 개요/m.test(markdown)) {
    issues.push("강의 개요 헤더 형식 불일치");
  }
  if (/\[[^\]]*\]\((?!https?:\/\/|#)/.test(markdown)) {
    issues.push("상대 링크 또는 깨진 링크 의심");
  }

  return {
    ok: issues.length === 0,
    issues
  };
}

async function loadTranscript(transcriptPath) {
  return JSON.parse(await fs.readFile(transcriptPath, "utf8"));
}

async function loadTemplate() {
  return fs.readFile(notePromptPath, "utf8");
}

async function generateLectureNote({ transcriptPath, outputPath, timeoutMs }) {
  const generationTimeoutMs = Number(timeoutMs || settings.llm?.note_generation_timeout_ms || 180000);
  const deadlineAt = Date.now() + generationTimeoutMs;
  const remainingTime = () => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      throw new Error(`Note generation timed out after ${generationTimeoutMs}ms`);
    }
    return remaining;
  };
  const transcript = await loadTranscript(transcriptPath);
  const template = await loadTemplate();
  const metadata = transcript.metadata || {};
  const subjectContext = subjectContexts[metadata.subject];
  if (!subjectContext) {
    throw new Error(`Subject context not found for ${metadata.subject}`);
  }

  const preprocessed = preprocessTranscript(transcript);
  const baseSessionId = `autolecture-note:${metadata.subject}:w${metadata.week}:l${metadata.lecture}`;

  const structurePrompt = buildStructurePrompt(metadata, subjectContext, preprocessed);
  const structureReply = await callOpenClaw(`${structurePrompt}\n\nJSON만 출력해라.`, `${baseSessionId}:structure`, {
    timeoutMs: remainingTime()
  });
  const structure = JSON.parse(extractJsonBlock(structureReply));

  let lastIssues = [];
  let markdown = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const extraInstruction = lastIssues.length ? `이전 결과의 문제를 수정해라: ${lastIssues.join(", ")}` : "";
    const notePrompt = buildNotePrompt(template, metadata, subjectContext, structure, preprocessed, extraInstruction);
    const reply = await callOpenClaw(notePrompt, `${baseSessionId}:note:${attempt}`, {
      timeoutMs: remainingTime()
    });
    markdown = postProcessMarkdown(reply, metadata, subjectContext);
    const validation = validateMarkdown(markdown);
    if (validation.ok) {
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, `${markdown}\n`, "utf8");
      return {
        outputPath,
        structure,
        validation,
        characterCount: markdown.length,
        lectureTopic: structure.lecture_topic || `${metadata.week}주차 ${metadata.lecture}강`,
        metadata
      };
    }
    lastIssues = validation.issues;
  }

  throw new Error(`Note validation failed: ${lastIssues.join(", ")}`);
}

async function generateNoticeNote({ notice }) {
  const subjectContext = subjectContexts[notice.subject_id] || {
    name: notice.subject_name || notice.subject_id || "미상",
    field: "학사공지",
    key_themes: [],
    note_focus: "중요 일정과 필요한 조치 중심 정리"
  };
  const sessionId = `autolecture-notice:${notice.subject_id || notice.subject_name || "unknown"}:${notice.notice_id || Date.now()}`;
  let processed;
  let importanceSource = "llm";
  let matchedImportanceKeywords = [];

  try {
    const reply = await callOpenClaw(buildNoticeStructurePrompt(notice, subjectContext), sessionId);
    processed = JSON.parse(extractJsonBlock(reply));
  } catch (error) {
    const fallback = buildNoticeKeywordFallback(notice, error);
    processed = fallback.processed;
    importanceSource = fallback.importanceSource;
    matchedImportanceKeywords = fallback.matchedImportanceKeywords;
  }

  const normalizedImportance = normalizeImportance(processed);
  const markdown = renderNoticeMarkdown(notice, {
    ...processed,
    importance: normalizedImportance.importance
  });
  const category = normalizeNoticeCategory(processed.category);

  return {
    markdown,
    characterCount: markdown.length,
    summaryTitle: processed.summary_title || notice.title || "공지 가공 노트",
    smartAlert: processed.smart_alert || `${notice.subject_name || "공지"}: ${notice.title || "새 공지"}`,
    urgency: normalizedImportance.importance === "important" ? "high" : "medium",
    category,
    importance: normalizedImportance.importance,
    importanceLabel: normalizedImportance.label,
    importanceSource,
    matchedImportanceKeywords,
    overview: processed.overview || "없음",
    scheduleSummary: processed.schedule_summary || "없음",
    requiredActionSummary: processed.required_action_summary || "없음",
    keyPoints: Array.isArray(processed.key_points) ? processed.key_points : [],
    requiredActions: Array.isArray(processed.required_actions) ? processed.required_actions : [],
    scheduleItems: Array.isArray(processed.schedule_items) ? processed.schedule_items : []
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input || !args.output) {
    throw new Error("Usage: node modules/note_generator.js --input=... --output=...");
  }

  const inputPath = path.resolve(projectRoot, args.input);
  const outputPath = path.resolve(projectRoot, args.output);
  const result = await generateLectureNote({
    transcriptPath: inputPath,
    outputPath
  });

  console.log(JSON.stringify({
    ok: true,
    output_path: result.outputPath,
    character_count: result.characterCount,
    validation: result.validation,
    structure: result.structure
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({
      ok: false,
      error: error.message
    }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  IMPORTANT_KEYWORDS,
  callOpenClaw,
  detectImportanceByKeyword,
  generateLectureNote,
  generateNoticeNote,
  mergeImportance,
  postProcessMarkdown,
  preprocessTranscript,
  validateMarkdown
};
