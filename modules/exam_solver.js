const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const { execFile } = require("child_process");

const settings = require(path.join(__dirname, "config_loader.js"));
const noteGenerator = require(path.join(__dirname, "note_generator.js"));
const { loadMaterialsHistory } = require(path.join(__dirname, "..", "scripts", "collect_materials.js"));
const { loadNoticesHistory } = require(path.join(__dirname, "..", "scripts", "collect_notices.js"));
const { resolveDataDir, resolveSettingsPath } = require(path.join(__dirname, "profile_manager.js"));

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(__dirname, "..");
const QUESTION_STOPWORDS = new Set([
  "question",
  "questions",
  "sample",
  "which",
  "what",
  "option",
  "options",
  "statement",
  "page",
  "select",
  "last",
  "number",
  "match",
  "matches",
  "most",
  "correct",
  "가장",
  "무엇",
  "무엇인가",
  "의미",
  "핵심",
  "적절한",
  "설명",
  "선택지",
  "문제",
  "퀴즈",
  "시험",
  "인가",
  "것",
  "대한"
]);

function getExamConfig() {
  const configured = settings.exam_solver || {};
  return {
    sessionRootDir: configured.session_root_dir || "data/exam_sessions",
    ocrScript: configured.ocr_script || "scripts/ocr_exam_image.py",
    ocrLang: configured.ocr_lang || "kor+eng",
    ocrPsm: Number.isFinite(Number(configured.ocr_psm)) ? Number(configured.ocr_psm) : 6,
    maxQuestions: Number.isFinite(Number(configured.max_questions)) ? Number(configured.max_questions) : 30,
    chunkChars: Number.isFinite(Number(configured.chunk_chars)) ? Number(configured.chunk_chars) : 900,
    snippetChars: Number.isFinite(Number(configured.snippet_chars)) ? Number(configured.snippet_chars) : 320,
    maxEvidencePerQuestion: Number.isFinite(Number(configured.max_evidence_per_question)) ? Number(configured.max_evidence_per_question) : 3,
    allowWebDefault: configured.allow_web_default === true,
    strongScoreThreshold: Number.isFinite(Number(configured.strong_score_threshold)) ? Number(configured.strong_score_threshold) : 12,
    weakScoreThreshold: Number.isFinite(Number(configured.weak_score_threshold)) ? Number(configured.weak_score_threshold) : 5,
    sourcePriority: configured.source_priority || { note: 3, material: 2, notice: 1, web: 0 }
  };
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

function hashText(value, length = 10) {
  return crypto.createHash("sha1").update(String(value || "")).digest("hex").slice(0, length);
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

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function tokenizeText(value) {
  return normalizeText(value)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !QUESTION_STOPWORDS.has(token) && !/^\d+$/.test(token));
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

async function writeJson(filePath, payload) {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function writeSessionState(statePath, payload) {
  await writeJson(statePath, {
    updated_at: new Date().toISOString(),
    ...payload
  });
}

function buildSessionId(subjectId, label = "exam") {
  return `${sanitizeSegment(subjectId || "subject", "subject")}-${sanitizeSegment(label, "exam")}-${hashText(`${subjectId}:${label}:${Date.now()}`)}`;
}

function buildSessionPaths(sessionId) {
  const config = getExamConfig();
  const sessionRoot = path.join(resolveSettingsPath(config.sessionRootDir), sessionId);
  return {
    sessionRoot,
    statePath: path.join(sessionRoot, "state.json"),
    inputsDir: path.join(sessionRoot, "inputs"),
    ocrDir: path.join(sessionRoot, "ocr"),
    parsedQuestionsPath: path.join(sessionRoot, "parsed_questions.json"),
    retrievalPath: path.join(sessionRoot, "retrieval.json"),
    answersPath: path.join(sessionRoot, "answers.json"),
    answersMarkdownPath: path.join(sessionRoot, "answers.md")
  };
}

async function listImageFilesFromDirectory(inputDir) {
  const allowedExtensions = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"]);
  const entries = await fs.readdir(inputDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && allowedExtensions.has(path.extname(entry.name).toLowerCase()))
    .map((entry) => path.join(inputDir, entry.name))
    .sort();
}

async function copyInputFiles(inputPaths, targetDir) {
  await ensureDir(targetDir);
  const copied = [];
  for (const [index, inputPath] of inputPaths.entries()) {
    const extension = path.extname(inputPath);
    const safeName = `${String(index + 1).padStart(2, "0")}_${sanitizeSegment(path.basename(inputPath, extension), `image-${index + 1}`)}${extension}`;
    const destination = path.join(targetDir, safeName);
    await fs.copyFile(inputPath, destination);
    copied.push(destination);
  }
  return copied;
}

function resolvePythonPath() {
  return [
    path.resolve(projectRoot, ".venv", "bin", "python3"),
    path.resolve(projectRoot, ".venv", "bin", "python")
  ];
}

async function getExistingPythonPath() {
  for (const candidate of resolvePythonPath()) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return resolvePythonPath()[0];
}

async function runLocalOcr(inputPaths, options = {}) {
  const pythonPath = await getExistingPythonPath();
  const config = getExamConfig();
  const scriptPath = path.resolve(projectRoot, options.ocrScript || config.ocrScript);
  const args = [scriptPath, ...inputPaths, `--lang=${options.ocrLang || config.ocrLang}`, `--psm=${options.ocrPsm || config.ocrPsm}`];
  const { stdout } = await execFileAsync(pythonPath, args, {
    cwd: projectRoot,
    maxBuffer: 20 * 1024 * 1024
  });
  return JSON.parse(stdout);
}

function flattenOcrLines(ocrPayload = {}) {
  const pages = Array.isArray(ocrPayload.pages) ? ocrPayload.pages : [];
  const lines = [];
  for (const page of pages) {
    for (const line of page.lines || []) {
      lines.push({
        page_no: page.page_no,
        text: normalizeText(line.text),
        confidence: Number(line.confidence || 0),
        top: Number(line.top || 0),
        left: Number(line.left || 0)
      });
    }
  }
  return lines.filter((line) => line.text);
}

function parseQuestionMarker(line) {
  const text = normalizeText(line);
  const patterns = [
    /^(?:문제\s*)?(\d{1,2})[.)]\s*(.+)$/u,
    /^(?:문제\s*)?(\d{1,2})\s*[-:]\s*(.+)$/u,
    /^(?:Q|q)(\d{1,2})[.)]?\s*(.+)$/u
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      return {
        number: Number(match[1]),
        body: normalizeText(match[2])
      };
    }
  }
  return null;
}

function parseOptionMarker(line) {
  const text = normalizeText(line);
  const patterns = [
    /^(①|②|③|④|⑤)\s*(.+)$/u,
    /^([1-5])[.)]\s*(.+)$/u,
    /^([A-Ea-e])[.)]\s*(.+)$/u,
    /^(ㄱ|ㄴ|ㄷ|ㄹ|ㅁ)[.)]?\s*(.+)$/u
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      return {
        label: match[1],
        text: normalizeText(match[2])
      };
    }
  }
  return null;
}

function shouldTreatAsQuestion(questionMarker, optionMarker) {
  if (!questionMarker) {
    return false;
  }
  if (!optionMarker) {
    return true;
  }
  const wordCount = tokenizeText(questionMarker.body).length;
  return /[?？]$/.test(questionMarker.body) || wordCount >= 4;
}

function createQuestion(index, questionNo = null) {
  return {
    question_no: questionNo || index + 1,
    extracted_question: "",
    options: [],
    context_lines: []
  };
}

function finalizeQuestion(question) {
  return {
    ...question,
    extracted_question: normalizeText(question.extracted_question),
    options: (question.options || []).map((option) => ({
      label: option.label,
      text: normalizeText(option.text)
    })).filter((option) => option.text),
    context_lines: (question.context_lines || []).map((line) => normalizeText(line)).filter(Boolean)
  };
}

function parseQuestionsFromLines(lines, options = {}) {
  const maxQuestions = Number(options.maxQuestions || getExamConfig().maxQuestions || 30);
  const questions = [];
  const warnings = [];
  let current = null;

  const pushCurrent = () => {
    if (!current) {
      return;
    }
    const finalized = finalizeQuestion(current);
    if (finalized.extracted_question || finalized.options.length) {
      questions.push(finalized);
    }
    current = null;
  };

  for (const line of lines) {
    const questionMarker = parseQuestionMarker(line.text);
    const optionMarker = parseOptionMarker(line.text);
    if (!current) {
      if (questionMarker) {
        if (questions.length >= maxQuestions) {
          warnings.push(`문제 수가 ${maxQuestions}개를 초과하여 이후 항목은 생략했습니다.`);
          break;
        }
        current = createQuestion(questions.length, questionMarker.number);
        current.extracted_question = questionMarker.body;
        current.context_lines.push(line.text);
        continue;
      }
      current = createQuestion(questions.length);
    }

    if (questionMarker && shouldTreatAsQuestion(questionMarker, optionMarker)) {
      pushCurrent();
      if (questions.length >= maxQuestions) {
        warnings.push(`문제 수가 ${maxQuestions}개를 초과하여 이후 항목은 생략했습니다.`);
        break;
      }
      current = createQuestion(questions.length, questionMarker.number);
      current.extracted_question = questionMarker.body;
      current.context_lines.push(line.text);
      continue;
    }

    if (optionMarker) {
      current.options.push(optionMarker);
      current.context_lines.push(line.text);
      continue;
    }

    if (current.options.length) {
      current.options[current.options.length - 1].text = `${current.options[current.options.length - 1].text} ${line.text}`.trim();
    } else {
      current.extracted_question = `${current.extracted_question} ${line.text}`.trim();
    }
    current.context_lines.push(line.text);
  }
  pushCurrent();

  const normalized = questions.slice(0, maxQuestions).map((question, index) => ({
    ...question,
    question_no: Number(question.question_no || index + 1) || index + 1
  }));

  if (!normalized.length && lines.length) {
    normalized.push({
      question_no: 1,
      extracted_question: lines.map((line) => line.text).join(" ").trim(),
      options: [],
      context_lines: lines.map((line) => line.text)
    });
    warnings.push("문제 번호를 감지하지 못해 전체 OCR 텍스트를 하나의 문제로 처리했습니다.");
  }

  return {
    questions: normalized,
    warnings,
    truncated: normalized.length >= maxQuestions && lines.length > normalized.length
  };
}

async function walkFiles(rootDir, extensions = []) {
  const results = [];
  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (!extensions.length || extensions.includes(path.extname(entry.name).toLowerCase())) {
          results.push(fullPath);
        }
      }
    }
  }
  if (await pathExists(rootDir)) {
    await walk(rootDir);
  }
  return results.sort();
}

function stripMarkdown(text) {
  return String(text || "")
    .replace(/^#+\s+/gm, "")
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .replace(/[>*`_-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function chunkText(text, chunkChars) {
  const normalized = String(text || "").replace(/\r/g, "").trim();
  if (!normalized) {
    return [];
  }
  const paragraphs = normalized.split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  for (const paragraph of paragraphs) {
    if ((`${current}\n\n${paragraph}`).trim().length > chunkChars && current) {
      chunks.push(current.trim());
      current = paragraph;
    } else {
      current = current ? `${current}\n\n${paragraph}` : paragraph;
    }
  }
  if (current) {
    chunks.push(current.trim());
  }
  return chunks;
}

async function buildNoteChunks(subjectId) {
  const noteRoot = path.join(resolveDataDir("notes"), subjectId);
  const files = await walkFiles(noteRoot, [".md"]);
  const chunks = [];
  const chunkChars = getExamConfig().chunkChars;
  for (const filePath of files) {
    const markdown = await fs.readFile(filePath, "utf8");
    const title = markdown.split("\n").find((line) => line.startsWith("# "))?.replace(/^#\s+/, "") || path.basename(filePath, ".md");
    for (const [index, chunk] of chunkText(stripMarkdown(markdown), chunkChars).entries()) {
      chunks.push({
        chunk_id: `note:${subjectId}:${path.basename(filePath, ".md")}:${index + 1}`,
        source_type: "note",
        logical_source: title,
        source_path: toRelativeProjectPath(filePath),
        text: chunk
      });
    }
  }
  return chunks;
}

async function buildMaterialChunks(subjectId) {
  const history = await loadMaterialsHistory();
  const chunks = [];
  const chunkChars = getExamConfig().chunkChars;
  for (const material of history.processed_materials || []) {
    if (material.subject_id !== subjectId) {
      continue;
    }
    const baseText = [
      material.index?.source_excerpt,
      ...(material.index?.preserved_points || []),
      material.title,
      material.index?.summary,
      material.index?.snippet,
      ...(material.index?.practical_details || []),
      material.content,
    ].filter(Boolean).join("\n\n");
    const extractedPaths = (material.files || []).map((file) => file.extraction?.text_path).filter(Boolean);
    let extractedText = "";
    for (const extractedPath of extractedPaths) {
      const absolute = resolveProjectPath(extractedPath);
      if (!absolute) {
        continue;
      }
      extractedText += `\n\n${await fs.readFile(absolute, "utf8").catch(() => "")}`;
    }
    const text = `${baseText}\n\n${extractedText}`.trim();
    for (const [index, chunk] of chunkText(text, chunkChars).entries()) {
      chunks.push({
        chunk_id: `material:${material.material_key}:${index + 1}`,
        source_type: "material",
        logical_source: material.title,
        source_path: material.files?.[0]?.local_path || material.material_key,
        text: chunk,
        flags: material.index?.relevant_flags || {}
      });
    }
  }
  return chunks;
}

async function buildNoticeChunks(subjectId) {
  const history = await loadNoticesHistory();
  const chunks = [];
  const chunkChars = getExamConfig().chunkChars;
  for (const notice of history.processed_notices || []) {
    if (notice.subject_id !== subjectId) {
      continue;
    }
    const attachmentSummaries = (notice.attachments || []).map((attachment) => [
      attachment.original_name,
      attachment.summary?.summary,
      ...(attachment.summary?.practical_details || [])
    ].filter(Boolean).join(" "));
    const text = [
      notice.summaryTitle,
      notice.overview,
      notice.scheduleSummary,
      notice.requiredActionSummary,
      ...(notice.keyPoints || []),
      ...(notice.requiredActions || []),
      ...attachmentSummaries,
      notice.content
    ].filter(Boolean).join("\n\n");
    for (const [index, chunk] of chunkText(text, chunkChars).entries()) {
      chunks.push({
        chunk_id: `notice:${notice.notice_id}:${index + 1}`,
        source_type: "notice",
        logical_source: notice.summaryTitle || notice.title,
        source_path: notice.url || `notice:${notice.notice_id}`,
        text: chunk,
        importance: notice.importance || "general"
      });
    }
  }
  return chunks;
}

async function buildGroundingIndex(subjectId, options = {}) {
  const chunks = [
    ...(await buildNoteChunks(subjectId)),
    ...(await buildMaterialChunks(subjectId)),
    ...(await buildNoticeChunks(subjectId))
  ];

  if (options.allowWeb === true && Array.isArray(options.webSources)) {
    for (const [index, source] of options.webSources.entries()) {
      for (const [chunkIndex, chunk] of chunkText(source.text || source.excerpt || "", getExamConfig().chunkChars).entries()) {
        chunks.push({
          chunk_id: `web:${index + 1}:${chunkIndex + 1}`,
          source_type: "web",
          logical_source: source.title || source.url,
          source_path: source.url || null,
          text: chunk
        });
      }
    }
  }

  return chunks;
}

function buildSnippet(text, tokens, maxChars) {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  const lower = normalized.toLowerCase();
  const matchToken = (tokens || []).find((token) => lower.includes(token.toLowerCase()));
  if (!matchToken) {
    return normalized.slice(0, maxChars);
  }
  const index = lower.indexOf(matchToken.toLowerCase());
  const start = Math.max(index - Math.floor(maxChars / 3), 0);
  return normalized.slice(start, start + maxChars);
}

function scoreChunkForQuestion(chunk, question, config) {
  const queryText = [
    question.extracted_question,
    ...(question.options || []).map((option) => option.text)
  ].filter(Boolean).join(" ");
  const questionTokens = tokenizeText(queryText);
  const chunkTokens = tokenizeText(chunk.text);
  const chunkTokenSet = new Set(chunkTokens);
  let overlap = 0;
  for (const token of questionTokens) {
    if (chunkTokenSet.has(token)) {
      overlap += 1;
    }
  }
  if (overlap === 0) {
    return {
      score: 0,
      overlap,
      questionTokens
    };
  }
  const sourceBonus = Number(config.sourcePriority?.[chunk.source_type] || 0);
  const flagBonus = chunk.flags?.exam ? 2 : chunk.flags?.assignment ? 1 : 0;
  const score = overlap * 3 + sourceBonus + flagBonus + (chunk.importance === "important" ? 1 : 0);
  return {
    score,
    overlap,
    questionTokens
  };
}

function retrieveEvidenceForQuestion(question, chunks, config) {
  const results = [];
  for (const chunk of chunks) {
    const scored = scoreChunkForQuestion(chunk, question, config);
    if (scored.score <= 0) {
      continue;
    }
    results.push({
      chunk_id: chunk.chunk_id,
      source_type: chunk.source_type,
      logical_source: chunk.logical_source,
      source_path: chunk.source_path,
      retrieval_score: scored.score,
      ranking_reason: `${scored.overlap}개 키워드 일치 + ${chunk.source_type} 우선순위`,
      evidence_snippet: buildSnippet(chunk.text, scored.questionTokens, config.snippetChars),
      full_text: chunk.text
    });
  }
  return results.sort((left, right) => right.retrieval_score - left.retrieval_score).slice(0, config.maxEvidencePerQuestion);
}

function buildGroundedAnswerPrompt(question, evidences) {
  return [
    "당신은 수업 자료에 근거해서만 시험 문제를 푸는 조교이다.",
    "",
    "규칙:",
    "- 제공된 근거 자료만 사용한다.",
    "- 수업 자료에서 확인되지 않으면 반드시 '수업 자료에서 확인되지 않습니다.'라고 답한다.",
    "- confidence는 ✅, ⚠️, ❓ 중 하나만 사용한다.",
    "- 근거가 약하거나 해석이 필요한 경우는 ⚠️, 근거가 부족하면 ❓.",
    "- 객관식이면 선택지 텍스트 기준으로 답하고, 이유를 덧붙인다.",
    "- JSON만 출력한다.",
    "",
    "출력 JSON 스키마:",
    "{",
    '  "answer": "최종 답변",',
    '  "confidence": "✅|⚠️|❓",',
    '  "rationale": "짧은 근거 설명",',
    '  "grounded": true 또는 false',
    "}",
    "",
    `문제: ${question.extracted_question}`,
    question.options?.length ? `선택지: ${question.options.map((option) => `${option.label} ${option.text}`).join(" / ")}` : "선택지 없음",
    "",
    "근거 자료:",
    JSON.stringify(evidences.map((evidence) => ({
      chunk_id: evidence.chunk_id,
      source_type: evidence.source_type,
      logical_source: evidence.logical_source,
      source_path: evidence.source_path,
      retrieval_score: evidence.retrieval_score,
      evidence_snippet: evidence.evidence_snippet
    })), null, 2)
  ].join("\n");
}

function deriveConfidenceFromEvidence(evidences, config, llmConfidence, grounded) {
  const topScore = evidences[0]?.retrieval_score || 0;
  if (!grounded || topScore < config.weakScoreThreshold || !evidences.length) {
    return "❓";
  }
  if (llmConfidence === "❓") {
    return "❓";
  }
  if (topScore >= config.strongScoreThreshold && evidences.length >= 2) {
    return "✅";
  }
  return "⚠️";
}

function buildFallbackAnswer(question, evidences, config, error = null) {
  const top = evidences[0] || null;
  if (!top || top.retrieval_score < config.weakScoreThreshold) {
    return {
      answer: "수업 자료에서 확인되지 않습니다.",
      confidence: "❓",
      rationale: error?.message || "질문과 직접적으로 연결되는 수업 자료 근거를 찾지 못했습니다.",
      grounded: false
    };
  }
  return {
    answer: question.options?.length
      ? `가능성이 가장 높은 선택지는 '${question.options[0].text}'로 보이지만 수업 자료 근거가 충분하지 않습니다.`
      : "수업 자료 일부와 관련은 있지만 답을 확정하기 어렵습니다.",
    confidence: top.retrieval_score >= config.strongScoreThreshold ? "⚠️" : "❓",
    rationale: `${top.logical_source}에서 관련 설명이 보이지만 직접 정답을 확정할 수준은 아닙니다.`,
    grounded: top.retrieval_score >= config.weakScoreThreshold
  };
}

async function answerQuestion(question, evidences, config) {
  if (!evidences.length || evidences[0].retrieval_score < config.weakScoreThreshold) {
    return buildFallbackAnswer(question, evidences, config);
  }

  try {
    const sessionId = `autolecture-exam:${question.question_no}`;
    const response = await noteGenerator.callOpenClaw(buildGroundedAnswerPrompt(question, evidences), sessionId);
    const parsed = JSON.parse(extractJsonObject(response));
    const grounded = parsed.grounded === true;
    return {
      answer: normalizeText(parsed.answer || "수업 자료에서 확인되지 않습니다."),
      confidence: deriveConfidenceFromEvidence(evidences, config, parsed.confidence, grounded),
      rationale: normalizeText(parsed.rationale || ""),
      grounded
    };
  } catch (error) {
    return buildFallbackAnswer(question, evidences, config, error);
  }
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

function summarizeAnswers(answers) {
  return {
    total_questions: answers.length,
    grounded_count: answers.filter((answer) => answer.grounded === true && answer.confidence === "✅").length,
    uncertain_count: answers.filter((answer) => answer.confidence === "⚠️").length,
    insufficient_count: answers.filter((answer) => answer.confidence === "❓").length
  };
}

function formatAnswersMarkdown(subjectId, answers, summary) {
  const lines = [
    `# 시험 문제 풀이 결과 (${subjectId})`,
    "",
    `- 총 문제 수: ${summary.total_questions}`,
    `- 근거 충분 수: ${summary.grounded_count}`,
    `- 불확실 수: ${summary.uncertain_count}`,
    `- 근거 부족 수: ${summary.insufficient_count}`,
    ""
  ];

  for (const answer of answers) {
    lines.push(`## 문제 ${answer.question_no}`);
    lines.push(`- 문제: ${answer.extracted_question}`);
    if (answer.options?.length) {
      lines.push(`- 선택지: ${answer.options.map((option) => `${option.label} ${option.text}`).join(" / ")}`);
    }
    lines.push(`- 답변: ${answer.answer}`);
    lines.push(`- 확신도: ${answer.confidence}`);
    lines.push(`- 근거 설명: ${answer.rationale}`);
    lines.push(`- grounded: ${answer.grounded ? "true" : "false"}`);
    lines.push("- 근거:");
    if (answer.evidence?.length) {
      for (const evidence of answer.evidence) {
        lines.push(`  - [${evidence.source_type}] ${evidence.logical_source} (${evidence.ranking_reason})`);
        lines.push(`    - ${evidence.evidence_snippet}`);
      }
    } else {
      lines.push("  - 근거 없음");
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

async function loadInputCache(cachePath) {
  const resolvedPath = resolveProjectPath(cachePath);
  if (!resolvedPath) {
    throw new Error("Input cache path is required.");
  }
  return JSON.parse(await fs.readFile(resolvedPath, "utf8"));
}

function normalizeCachedQuestions(payload) {
  if (Array.isArray(payload.questions)) {
    return payload.questions;
  }
  if (Array.isArray(payload.parsed_questions?.questions)) {
    return payload.parsed_questions.questions;
  }
  if (Array.isArray(payload)) {
    return payload;
  }
  return [];
}

async function solveExamSession(options = {}) {
  const subjectId = String(options.subjectId || "").trim();
  if (!subjectId) {
    throw new Error("subjectId is required.");
  }
  const config = getExamConfig();
  const sessionId = options.sessionId || buildSessionId(subjectId, options.sessionLabel || path.basename(options.image || options.inputDir || "exam"));
  const paths = buildSessionPaths(sessionId);
  await Promise.all([ensureDir(paths.inputsDir), ensureDir(paths.ocrDir)]);
  await writeSessionState(paths.statePath, {
    status: "started",
    session_id: sessionId,
    subject_id: subjectId,
    dry_run: options.dryRun === true
  });

  let ocrPayload = null;
  let parsedQuestions = [];
  let parsingWarnings = [];

  if (options.inputCachePath) {
    const cachePayload = await loadInputCache(options.inputCachePath);
    const cachedQuestions = normalizeCachedQuestions(cachePayload);
    if (cachedQuestions.length) {
      parsedQuestions = cachedQuestions;
      if (parsedQuestions.length > (options.maxQuestions || config.maxQuestions)) {
        parsingWarnings.push(`입력 질문 수가 ${options.maxQuestions || config.maxQuestions}개를 초과하여 나머지는 생략합니다.`);
      }
    } else if (cachePayload.ocr) {
      ocrPayload = cachePayload.ocr;
    } else {
      throw new Error("Input cache did not contain questions or OCR payload.");
    }
  }

  if (!parsedQuestions.length) {
    if (!ocrPayload) {
      let inputPaths = [];
      if (options.image) {
        inputPaths = [resolveProjectPath(options.image)].filter(Boolean);
      } else if (options.inputDir) {
        inputPaths = await listImageFilesFromDirectory(resolveProjectPath(options.inputDir));
      }
      if (!inputPaths.length) {
        throw new Error("Provide --image, --input-dir, or --input-cache.");
      }
      const copiedInputPaths = await copyInputFiles(inputPaths, paths.inputsDir);
      ocrPayload = await runLocalOcr(copiedInputPaths, options);
      await writeJson(path.join(paths.ocrDir, "ocr_results.json"), ocrPayload);
      await writeSessionState(paths.statePath, {
        status: "ocr_completed",
        session_id: sessionId,
        subject_id: subjectId,
        dry_run: options.dryRun === true,
        ocr_page_count: Number(ocrPayload.page_count || 0)
      });
    }

    const lines = flattenOcrLines(ocrPayload);
    const parsed = parseQuestionsFromLines(lines, { maxQuestions: options.maxQuestions || config.maxQuestions });
    parsedQuestions = parsed.questions;
    parsingWarnings = parsed.warnings;
  }

  const groundingIndex = await buildGroundingIndex(subjectId, {
    allowWeb: options.allowWeb === true,
    webSources: options.webSources || []
  });
  await writeSessionState(paths.statePath, {
    status: "retrieval_ready",
    session_id: sessionId,
    subject_id: subjectId,
    dry_run: options.dryRun === true,
    question_count: parsedQuestions.length,
    grounding_chunk_count: groundingIndex.length
  });

  const retrieval = [];
  const answers = [];
  for (const question of parsedQuestions.slice(0, options.maxQuestions || config.maxQuestions)) {
    const evidence = retrieveEvidenceForQuestion(question, groundingIndex, config);
    retrieval.push({
      question_no: question.question_no,
      extracted_question: question.extracted_question,
      evidence
    });
    const answered = await answerQuestion(question, evidence, config);
    answers.push({
      question_no: question.question_no,
      extracted_question: question.extracted_question,
      options: question.options || [],
      answer: answered.answer,
      confidence: answered.confidence,
      rationale: answered.rationale,
      evidence: evidence.map(({ chunk_id, source_type, logical_source, source_path, evidence_snippet, ranking_reason, retrieval_score }) => ({
        chunk_id,
        source_type,
        logical_source,
        source_path,
        evidence_snippet,
        ranking_reason,
        retrieval_score
      })),
      grounded: answered.grounded === true
    });
  }

  const summary = summarizeAnswers(answers);
  const payload = {
    session_id: sessionId,
    subject_id: subjectId,
    dry_run: options.dryRun === true,
    generated_at: new Date().toISOString(),
    parsing_warnings: parsingWarnings,
    summary,
    questions: answers
  };
  await writeJson(paths.parsedQuestionsPath, {
    session_id: sessionId,
    subject_id: subjectId,
    questions: parsedQuestions,
    warnings: parsingWarnings
  });
  await writeJson(paths.retrievalPath, {
    session_id: sessionId,
    subject_id: subjectId,
    questions: retrieval
  });
  await writeJson(paths.answersPath, payload);
  await fs.writeFile(paths.answersMarkdownPath, formatAnswersMarkdown(subjectId, answers, summary), "utf8");
  await writeSessionState(paths.statePath, {
    status: "completed",
    session_id: sessionId,
    subject_id: subjectId,
    dry_run: options.dryRun === true,
    summary,
    answers_path: toRelativeProjectPath(paths.answersPath)
  });

  return {
    ok: true,
    session_id: sessionId,
    subject_id: subjectId,
    dry_run: options.dryRun === true,
    parsing_warnings: parsingWarnings,
    summary,
    state_path: toRelativeProjectPath(paths.statePath),
    parsed_questions_path: toRelativeProjectPath(paths.parsedQuestionsPath),
    retrieval_path: toRelativeProjectPath(paths.retrievalPath),
    answers_path: toRelativeProjectPath(paths.answersPath),
    answers_markdown_path: toRelativeProjectPath(paths.answersMarkdownPath),
    input_dir: toRelativeProjectPath(paths.inputsDir),
    ocr_dir: toRelativeProjectPath(paths.ocrDir),
    answers
  };
}

module.exports = {
  buildGroundingIndex,
  getExamConfig,
  parseQuestionsFromLines,
  retrieveEvidenceForQuestion,
  solveExamSession,
  toRelativeProjectPath,
  runLocalOcr
};
