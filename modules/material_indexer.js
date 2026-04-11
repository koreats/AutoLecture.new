const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const { execFile } = require("child_process");

const settings = require(path.join(__dirname, "config_loader.js"));
const noteGenerator = require(path.join(__dirname, "note_generator.js"));
const { resolveSettingsPath } = require(path.join(__dirname, "profile_manager.js"));

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(__dirname, "..");

const MATERIAL_KEYWORDS = {
  assignment: ["과제", "레포트", "보고서", "제출", "양식"],
  exam: ["시험", "퀴즈", "평가", "중간고사", "기말고사"],
  attendance: ["출석", "참여도", "출결", "인정"],
  practice: ["실습", "실험", "실기", "준비물", "실습일지"]
};

function getMaterialConfig() {
  const configured = settings.materials || {};
  return {
    rootDir: configured.root_dir || "data/materials",
    historyFile: configured.history_file || "data/materials_history.json",
    reportFile: configured.report_file || "data/reports/latest_materials_summary.json",
    originalDirName: configured.original_dir_name || "original",
    extractedDirName: configured.extracted_dir_name || "extracted",
    llmMaxChars: Number.isFinite(Number(configured.llm_max_chars)) ? Number(configured.llm_max_chars) : 10000,
    fallbackPreviewChars: Number.isFinite(Number(configured.fallback_preview_chars)) ? Number(configured.fallback_preview_chars) : 1200,
    snippetMaxChars: Number.isFinite(Number(configured.snippet_max_chars)) ? Number(configured.snippet_max_chars) : 320,
    preservedExcerptChars: Number.isFinite(Number(configured.preserved_excerpt_chars)) ? Number(configured.preserved_excerpt_chars) : 6000,
    telegramMaxItems: Number.isFinite(Number(configured.telegram_max_items)) ? Number(configured.telegram_max_items) : 2,
    driveFolderPath: configured.drive_folder_path || settings.google_drive?.folder_paths?.materials || "강의자료",
    notionRootTitle: configured.notion_root_title || "📚 강의자료"
  };
}

function hashText(value, length = 12) {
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

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function resolveMaterialPath(relativeOrAbsolutePath) {
  if (!relativeOrAbsolutePath) {
    return null;
  }
  return path.isAbsolute(relativeOrAbsolutePath)
    ? relativeOrAbsolutePath
    : path.resolve(projectRoot, relativeOrAbsolutePath);
}

function detectMimeType(fileName) {
  const extension = path.extname(String(fileName || "")).toLowerCase();
  const mimeTypes = {
    ".pdf": "application/pdf",
    ".hwp": "application/x-hwp",
    ".hwpx": "application/haansofthwpx",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".zip": "application/zip"
  };
  return mimeTypes[extension] || "application/octet-stream";
}

function buildMaterialKey(material = {}) {
  const materialId = sanitizeSegment(material.material_id || material.source_id || "", "nomaterial");
  const date = String(material.date || "undated").replace(/[^0-9]/g, "").slice(0, 8) || "undated";
  const titleHash = hashText(`${material.subject_id || ""}:${material.title || ""}`, 10);
  return `material-${materialId}-${date}-${titleHash}`;
}

function getMaterialDirectories(material = {}) {
  const config = getMaterialConfig();
  const materialKey = material.material_key || buildMaterialKey(material);
  const materialRoot = path.join(resolveSettingsPath(config.rootDir), material.subject_id || "unknown", materialKey);
  return {
    materialKey,
    materialRoot,
    originalDir: path.join(materialRoot, config.originalDirName),
    extractedDir: path.join(materialRoot, config.extractedDirName)
  };
}

async function ensureMaterialDirectories(material = {}) {
  const directories = getMaterialDirectories(material);
  await fs.mkdir(directories.originalDir, { recursive: true });
  await fs.mkdir(directories.extractedDir, { recursive: true });
  return directories;
}

function buildMaterialFileId(descriptor = {}) {
  return `mat-${hashText(`${descriptor.original_name || descriptor.file_name || ""}|${descriptor.source_url || ""}|${descriptor.index || 0}`, 12)}`;
}

function normalizeMaterialFileRecord(rawFile = {}, material = {}) {
  const relativeLocalPath = rawFile.local_path || rawFile.localPath || null;
  const localPath = resolveMaterialPath(relativeLocalPath);
  const extension = path.extname(rawFile.original_name || rawFile.file_name || rawFile.saved_name || "").toLowerCase();
  const fileId = rawFile.file_id || buildMaterialFileId(rawFile);
  return {
    file_id: fileId,
    index: Number(rawFile.index || 0),
    original_name: rawFile.original_name || rawFile.file_name || rawFile.saved_name || `material-${fileId}${extension}`,
    saved_name: rawFile.saved_name || path.basename(localPath || rawFile.original_name || `material-${fileId}${extension}`),
    source_url: rawFile.source_url || null,
    local_path: localPath ? toRelativeProjectPath(localPath) : relativeLocalPath,
    local_absolute_path: localPath,
    file_extension: extension || path.extname(localPath || "").toLowerCase(),
    mime_type: rawFile.mime_type || detectMimeType(rawFile.original_name || rawFile.saved_name || localPath || ""),
    size_bytes: Number(rawFile.size_bytes || 0) || null,
    download: {
      status: rawFile.download?.status || rawFile.download_status || (localPath ? "downloaded" : "missing"),
      downloaded_at: rawFile.download?.downloaded_at || rawFile.downloaded_at || null,
      error: rawFile.download?.error || rawFile.download_error || null
    },
    extraction: rawFile.extraction || {
      status: "pending",
      extractor: null,
      char_count: 0,
      text_path: null,
      meta_path: null,
      warnings: [],
      error: null,
      truncated: false,
      preview: null
    },
    drive: rawFile.drive || {
      status: "pending",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: null,
      uploaded_at: null,
      error: null,
      reused_existing: false
    },
    material_key: material.material_key || rawFile.material_key || null
  };
}

async function runExtractText(localAbsolutePath) {
  const pythonCandidates = [
    path.resolve(projectRoot, ".venv", "bin", "python3"),
    path.resolve(projectRoot, ".venv", "bin", "python")
  ];
  let pythonPath = pythonCandidates[0];
  for (const candidate of pythonCandidates) {
    if (await pathExists(candidate)) {
      pythonPath = candidate;
      break;
    }
  }

  const scriptPath = path.resolve(projectRoot, "scripts", "extract_text.py");
  const args = [scriptPath, localAbsolutePath];
  const options = {
    cwd: projectRoot,
    maxBuffer: 20 * 1024 * 1024
  };

  try {
    const { stdout } = await execFileAsync(pythonPath, args, options);
    return JSON.parse(stdout);
  } catch (error) {
    const stdout = error?.stdout || "";
    if (stdout) {
      try {
        return JSON.parse(stdout);
      } catch {
      }
    }
    return {
      ok: false,
      extractor: "unknown",
      text: "",
      char_count: 0,
      warnings: ["Extraction failed."],
      error: {
        type: error?.name || "Error",
        message: error?.message || "Unknown extraction failure"
      },
      meta: {
        python_executable: pythonPath,
        command: [pythonPath, ...args]
      }
    };
  }
}

function truncateForLLM(text, maxChars) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return {
      text: "",
      truncated: false,
      originalCharCount: 0
    };
  }
  if (normalized.length <= maxChars) {
    return {
      text: normalized,
      truncated: false,
      originalCharCount: normalized.length
    };
  }
  return {
    text: `${normalized.slice(0, maxChars)}\n\n[... 이하 생략: 원문 ${normalized.length}자 중 ${maxChars}자만 LLM에 전달됨 ...]`,
    truncated: true,
    originalCharCount: normalized.length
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

function inferRelevantFlagsFromText(text) {
  const source = String(text || "");
  return {
    assignment: MATERIAL_KEYWORDS.assignment.some((keyword) => source.includes(keyword)),
    exam: MATERIAL_KEYWORDS.exam.some((keyword) => source.includes(keyword)),
    attendance: MATERIAL_KEYWORDS.attendance.some((keyword) => source.includes(keyword)),
    practice: MATERIAL_KEYWORDS.practice.some((keyword) => source.includes(keyword))
  };
}

function buildCombinedText(material = {}, files = []) {
  const sections = [];
  for (const file of files) {
    if (!file.extraction?.text) {
      continue;
    }
    sections.push(`### ${file.original_name}\n${file.extraction.text}`);
  }
  if (material.content) {
    sections.push(`### LMS 본문 (보조 맥락)\n${material.content}`);
  }
  return sections.join("\n\n").trim();
}

function splitTextIntoChunks(text, maxChars) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return [];
  }
  if (normalized.length <= maxChars) {
    return [normalized];
  }

  const sections = normalized.split(/\n{2,}/).map((section) => section.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  for (const section of sections) {
    const candidate = current ? `${current}\n\n${section}` : section;
    if (candidate.length > maxChars && current) {
      chunks.push(current.trim());
      current = section;
      continue;
    }
    current = candidate;
  }
  if (current) {
    chunks.push(current.trim());
  }
  return chunks;
}

function buildMaterialPrompt(material, files, combinedText, chunkMeta = null) {
  const chunkLine = chunkMeta ? `청크: ${chunkMeta.index}/${chunkMeta.total}` : null;
  return [
    "이 대학 강의자료를 분석하여 검색 가능한 JSON 인덱스를 생성해라.",
    "",
    `과목명: ${material.subject_name || material.subject_id || "미상"}`,
    `자료명: ${material.title || "미상"}`,
    `자료 게시일: ${material.date || "미상"}`,
    `파일 수: ${files.length}`,
    chunkLine,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "summary": "핵심 요약 3~8문장",',
    '  "keywords": ["중요 개념/키워드"],',
    '  "relevant_flags": {',
    '    "assignment": true 또는 false,',
    '    "exam": true 또는 false,',
    '    "attendance": true 또는 false,',
    '    "practice": true 또는 false',
    "  },",
    '  "practical_details": ["마감, 준비물, 제출 방식, 시험 범위 등 실질 정보"],',
    '  "preserved_points": ["원문 순서를 최대한 유지한 상세 핵심 사항"],',
    '  "uncertainties": ["불확실하거나 추가 확인이 필요한 항목"],',
    '  "snippet": "검색용 1~2문장 발췌",',
    '  "source_excerpt": "원문 표현을 최대한 유지한 발췌문",',
    '  "importance": "important|general"',
    "}",
    "",
    "규칙:",
    "- 첨부 원문이 가장 중요하다. LMS 본문은 보조 맥락으로만 사용한다.",
    "- 자료 전체를 보고 수강생에게 실제로 도움이 되는 정보 위주로 정리한다.",
    "- 가장 중요한 목표는 원문 정보를 가능한 한 빠뜨리지 않고 보존하는 것이다.",
    "- 정의, 날짜, 숫자, 분량, 범위, 절차, 주의사항은 생략하지 않는다.",
    "- preserved_points에는 원문 순서를 최대한 따라 상세 항목을 8~20개까지 정리한다.",
    "- source_excerpt에는 원문 표현을 최대한 유지한 대표 발췌를 충분한 길이로 담는다.",
    "- keywords에는 과목 개념, 법/용어, 시험 범위, 준비물 키워드를 우선 담는다.",
    "- practical_details에는 날짜, 시간, 분량, 제출 형식, 준비물, 평가 기준이 있으면 반드시 담는다.",
    "- uncertainties에는 시간 미확정, 제출처 미상 같은 항목만 적는다.",
    "- JSON만 출력해라.",
    "",
    "자료 텍스트:",
    combinedText || "(추출된 텍스트 없음)"
  ].join("\n");
}

function normalizeKeywords(rawKeywords = []) {
  return Array.isArray(rawKeywords)
    ? rawKeywords.map((item) => String(item).trim()).filter(Boolean).slice(0, 12)
    : [];
}

function normalizeTextList(values = [], limit = 24) {
  if (!Array.isArray(values)) {
    return [];
  }
  const seen = new Set();
  const items = [];
  for (const value of values) {
    const normalized = String(value || "").trim();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    items.push(normalized);
    if (items.length >= limit) {
      break;
    }
  }
  return items;
}

function normalizeIndexResult(rawIndex = {}, fallbackPreview = "") {
  const relevantFlags = {
    assignment: rawIndex.relevant_flags?.assignment === true,
    exam: rawIndex.relevant_flags?.exam === true,
    attendance: rawIndex.relevant_flags?.attendance === true,
    practice: rawIndex.relevant_flags?.practice === true
  };
  const importance = rawIndex.importance === "important"
    || relevantFlags.assignment
    || relevantFlags.exam
    || relevantFlags.attendance
    || relevantFlags.practice
    ? "important"
    : "general";
  return {
    status: rawIndex.status || "generated",
    summary: String(rawIndex.summary || fallbackPreview || "강의자료 요약 없음").trim(),
    keywords: normalizeKeywords(rawIndex.keywords),
    relevant_flags: relevantFlags,
    practical_details: Array.isArray(rawIndex.practical_details) ? rawIndex.practical_details.map((item) => String(item).trim()).filter(Boolean) : [],
    preserved_points: normalizeTextList(rawIndex.preserved_points, 30),
    uncertainties: Array.isArray(rawIndex.uncertainties) ? rawIndex.uncertainties.map((item) => String(item).trim()).filter(Boolean) : [],
    snippet: String(rawIndex.snippet || fallbackPreview).trim(),
    source_excerpt: String(rawIndex.source_excerpt || fallbackPreview).trim(),
    importance,
    importance_label: importance === "important" ? "🔴 중요" : "🟡 일반",
    fallback_error: rawIndex.fallback_error || null
  };
}

function buildFallbackIndex(material, files, error = null) {
  const config = getMaterialConfig();
  const previews = files
    .map((file) => file.extraction?.preview || "")
    .filter(Boolean);
  const combinedPreview = previews.join(" ").replace(/\s+/g, " ").trim().slice(0, config.fallbackPreviewChars);
  const inferredFlags = inferRelevantFlagsFromText([
    material.title,
    material.content,
    ...previews
  ].filter(Boolean).join("\n"));
  const keywords = normalizeKeywords([
    material.subject_name,
    material.title,
    ...(inferredFlags.assignment ? ["과제"] : []),
    ...(inferredFlags.exam ? ["시험"] : []),
    ...(inferredFlags.attendance ? ["출석"] : []),
    ...(inferredFlags.practice ? ["실습"] : [])
  ]);
  const practicalDetails = [];
  if (material.title) {
    practicalDetails.push(`자료명: ${material.title}`);
  }
  practicalDetails.push(`파일 수: ${files.length}`);
  for (const file of files) {
    if (file.extraction?.status && file.extraction.status !== "extracted") {
      practicalDetails.push(`${file.original_name}: ${file.extraction.status}`);
    }
  }

  return {
    status: error ? "fallback" : "generated",
    summary: combinedPreview || `${material.title || "강의자료"}의 인덱스를 생성했지만 일부 항목은 원문 확인이 필요합니다.`,
    keywords,
    relevant_flags: inferredFlags,
    practical_details: practicalDetails,
    preserved_points: normalizeTextList(previews.flatMap((preview) => preview.split(/(?<=[.!?])\s+/)).filter(Boolean), 20),
    uncertainties: files
      .map((file) => file.extraction?.error)
      .filter(Boolean)
      .concat(error?.message ? [error.message] : []),
    snippet: combinedPreview || `${material.title || "강의자료"} 원문 확인 필요`,
    source_excerpt: combinedPreview || `${material.title || "강의자료"} 원문 확인 필요`,
    importance: inferredFlags.assignment || inferredFlags.exam || inferredFlags.attendance || inferredFlags.practice ? "important" : "general",
    importance_label: inferredFlags.assignment || inferredFlags.exam || inferredFlags.attendance || inferredFlags.practice ? "🔴 중요" : "🟡 일반",
    fallback_error: error?.message || null
  };
}

function mergeChunkIndexes(chunkIndexes, fallbackPreview, config) {
  const relevant_flags = {
    assignment: chunkIndexes.some((chunk) => chunk.relevant_flags?.assignment),
    exam: chunkIndexes.some((chunk) => chunk.relevant_flags?.exam),
    attendance: chunkIndexes.some((chunk) => chunk.relevant_flags?.attendance),
    practice: chunkIndexes.some((chunk) => chunk.relevant_flags?.practice)
  };
  const importance = chunkIndexes.some((chunk) => chunk.importance === "important")
    || relevant_flags.assignment
    || relevant_flags.exam
    || relevant_flags.attendance
    || relevant_flags.practice
    ? "important"
    : "general";
  return {
    status: "generated",
    summary: chunkIndexes.map((chunk) => chunk.summary).filter(Boolean).join("\n\n").trim() || fallbackPreview,
    keywords: normalizeTextList(chunkIndexes.flatMap((chunk) => chunk.keywords || []), 20),
    relevant_flags,
    practical_details: normalizeTextList(chunkIndexes.flatMap((chunk) => chunk.practical_details || []), 40),
    preserved_points: normalizeTextList(chunkIndexes.flatMap((chunk) => chunk.preserved_points || []), 40),
    uncertainties: normalizeTextList(chunkIndexes.flatMap((chunk) => chunk.uncertainties || []), 20),
    snippet: (chunkIndexes.find((chunk) => chunk.snippet)?.snippet || fallbackPreview).slice(0, config.snippetMaxChars),
    source_excerpt: chunkIndexes.map((chunk) => chunk.source_excerpt).filter(Boolean).join("\n\n").slice(0, config.preservedExcerptChars),
    importance,
    importance_label: importance === "important" ? "🔴 중요" : "🟡 일반",
    fallback_error: null,
    chunk_count: chunkIndexes.length
  };
}

async function analyzeMaterialChunk(material, files, chunkText, chunkMeta, fallbackPreview) {
  const sessionId = `autolecture-material:${material.subject_id || "unknown"}:${material.material_id || material.material_key}:chunk:${chunkMeta.index}`;
  const response = await noteGenerator.callOpenClaw(buildMaterialPrompt(material, files, chunkText, chunkMeta), sessionId);
  const parsed = JSON.parse(extractJsonObject(response));
  return normalizeIndexResult(parsed, fallbackPreview);
}

async function writeExtractionArtifacts(material, file, extractionResult) {
  const directories = await ensureMaterialDirectories(material);
  const basename = sanitizeSegment(path.basename(file.original_name, path.extname(file.original_name)), `material-${file.index + 1}`);
  const prefix = String(file.index + 1).padStart(2, "0");
  const textPath = path.join(directories.extractedDir, `${prefix}_${basename}.txt`);
  const metaPath = path.join(directories.extractedDir, `${prefix}_${basename}.json`);
  if (extractionResult.text) {
    await fs.writeFile(textPath, `${extractionResult.text}\n`, "utf8");
  }
  await fs.writeFile(metaPath, `${JSON.stringify(extractionResult, null, 2)}\n`, "utf8");
  return {
    textPath: extractionResult.text ? toRelativeProjectPath(textPath) : null,
    metaPath: toRelativeProjectPath(metaPath)
  };
}

async function extractMaterialFile(material, file) {
  const localAbsolutePath = file.local_absolute_path || resolveMaterialPath(file.local_path);
  if (!localAbsolutePath || !(await pathExists(localAbsolutePath))) {
    return {
      status: "failed",
      extractor: null,
      char_count: 0,
      text: "",
      text_path: null,
      meta_path: null,
      warnings: ["Material file missing."],
      error: "Material file missing.",
      truncated: false,
      preview: null
    };
  }

  const result = await runExtractText(localAbsolutePath);
  const preview = String(result.text || "").replace(/\s+/g, " ").trim().slice(0, getMaterialConfig().fallbackPreviewChars) || null;
  const status = !result.ok
    ? (String(result.error?.message || "").includes("Unsupported file type") ? "unsupported" : "failed")
    : result.char_count > 0
      ? "extracted"
      : "empty";
  const artifactPaths = await writeExtractionArtifacts(material, file, result);
  return {
    status,
    extractor: result.extractor || null,
    char_count: Number(result.char_count || 0),
    text: result.text || "",
    text_path: artifactPaths.textPath,
    meta_path: artifactPaths.metaPath,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    error: result.error?.message || null,
    truncated: false,
    preview
  };
}

async function generateMaterialIndex(material, files) {
  const config = getMaterialConfig();
  const combinedText = buildCombinedText(material, files);
  const fallbackPreview = combinedText.replace(/\s+/g, " ").trim().slice(0, config.preservedExcerptChars);
  if (!combinedText) {
    return buildFallbackIndex(material, files);
  }

  const chunks = splitTextIntoChunks(combinedText, config.llmMaxChars);
  try {
    const chunkIndexes = [];
    for (const [index, chunk] of chunks.entries()) {
      const chunkIndex = await analyzeMaterialChunk(material, files, chunk, { index: index + 1, total: chunks.length }, fallbackPreview);
      chunkIndexes.push(chunkIndex);
    }
    const normalized = mergeChunkIndexes(chunkIndexes, fallbackPreview, config);
    return normalized;
  } catch (error) {
    const fallback = buildFallbackIndex(material, files, error);
    fallback.snippet = fallback.snippet.slice(0, config.snippetMaxChars);
    fallback.source_excerpt = String(fallback.source_excerpt || fallbackPreview).slice(0, config.preservedExcerptChars);
    return fallback;
  }
}

async function indexMaterial(material, options = {}) {
  const files = Array.isArray(material.files)
    ? material.files.map((file) => normalizeMaterialFileRecord(file, material))
    : [];
  const indexedFiles = [];

  for (const file of files) {
    const nextFile = { ...file };
    if (nextFile.download.status !== "downloaded") {
      nextFile.extraction = {
        ...nextFile.extraction,
        status: "skipped",
        error: nextFile.download.error || "Material file was not downloaded."
      };
      indexedFiles.push(nextFile);
      continue;
    }
    nextFile.extraction = await extractMaterialFile(material, nextFile);
    indexedFiles.push(nextFile);
  }

  const indexResult = await generateMaterialIndex(material, indexedFiles);
  return {
    files: indexedFiles.map(({ local_absolute_path, ...file }) => file),
    file_count: indexedFiles.length,
    index: indexResult,
    indexed_complete: indexedFiles.every((file) => file.extraction?.status !== "failed") || options.allowPartial === true
  };
}

function buildMaterialTelegramSummary(material) {
  const index = material.index || {};
  const files = Array.isArray(material.files) ? material.files : [];
  const driveUrl = files.find((file) => file.drive?.url)?.drive?.url || null;
  return {
    title: material.title || "자료명 미상",
    summary: index.summary || index.snippet || "강의자료 확인 필요",
    drive_url: driveUrl,
    file_count: files.length,
    importance: index.importance || "general"
  };
}

module.exports = {
  buildMaterialKey,
  buildMaterialTelegramSummary,
  ensureMaterialDirectories,
  getMaterialConfig,
  indexMaterial,
  normalizeMaterialFileRecord,
  toRelativeProjectPath
};
