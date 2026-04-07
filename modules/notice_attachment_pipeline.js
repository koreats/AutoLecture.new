const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const { execFile } = require("child_process");

const settings = require(path.join(__dirname, "..", "config", "settings.json"));
const noteGenerator = require(path.join(__dirname, "note_generator.js"));
const driveUploader = require(path.join(__dirname, "drive_uploader.js"));

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(__dirname, "..");

const ATTACHMENT_RELEVANCE_KEYWORDS = {
  assignment: ["과제", "레포트", "보고서", "제출", "양식", "파일명"],
  exam: ["시험", "중간고사", "기말고사", "퀴즈", "평가"],
  attendance: ["출석", "참여도", "참석", "인정"],
  liveClass: ["참여수업", "실시간", "zoom", "줌", "화상"]
};

function getAttachmentConfig() {
  const configured = settings.notice_attachments || {};
  return {
    rootDir: configured.root_dir || "data/notice_attachments",
    originalDirName: configured.original_dir_name || "original",
    extractedDirName: configured.extracted_dir_name || "extracted",
    llmMaxChars: Number.isFinite(Number(configured.llm_max_chars)) ? Number(configured.llm_max_chars) : 8000,
    fallbackPreviewChars: Number.isFinite(Number(configured.fallback_preview_chars)) ? Number(configured.fallback_preview_chars) : 1200,
    telegramMaxItems: Number.isFinite(Number(configured.telegram_max_items)) ? Number(configured.telegram_max_items) : 2,
    driveFolderPath: configured.drive_folder_path || settings.google_drive?.folder_paths?.notices || "공지 첨부파일"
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

function resolveAttachmentPath(relativeOrAbsolutePath) {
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

function buildNoticeKey(notice = {}) {
  const noticeId = sanitizeSegment(notice.notice_id || "", "noid");
  const date = String(notice.date || "undated").replace(/[^0-9]/g, "").slice(0, 8) || "undated";
  const titleHash = hashText(`${notice.subject_id || ""}:${notice.title || ""}`, 10);
  return `notice-${noticeId}-${date}-${titleHash}`;
}

function getNoticeDirectories(notice = {}) {
  const config = getAttachmentConfig();
  const noticeKey = notice.notice_key || buildNoticeKey(notice);
  const noticeRoot = path.resolve(projectRoot, config.rootDir, notice.subject_id || "unknown", noticeKey);
  return {
    noticeKey,
    noticeRoot,
    originalDir: path.join(noticeRoot, config.originalDirName),
    extractedDir: path.join(noticeRoot, config.extractedDirName)
  };
}

async function ensureNoticeDirectories(notice = {}) {
  const directories = getNoticeDirectories(notice);
  await fs.mkdir(directories.originalDir, { recursive: true });
  await fs.mkdir(directories.extractedDir, { recursive: true });
  return directories;
}

function buildAttachmentId(descriptor = {}) {
  return `att-${hashText(`${descriptor.original_name || descriptor.file_name || ""}|${descriptor.source_url || ""}|${descriptor.index || 0}`, 12)}`;
}

function normalizeAttachmentRecord(rawAttachment = {}, notice = {}) {
  const relativeLocalPath = rawAttachment.local_path || rawAttachment.localPath || null;
  const localPath = resolveAttachmentPath(relativeLocalPath);
  const extension = path.extname(rawAttachment.original_name || rawAttachment.file_name || rawAttachment.saved_name || "").toLowerCase();
  const attachmentId = rawAttachment.attachment_id || buildAttachmentId(rawAttachment);
  return {
    attachment_id: attachmentId,
    index: Number(rawAttachment.index || 0),
    original_name: rawAttachment.original_name || rawAttachment.file_name || rawAttachment.saved_name || `attachment-${attachmentId}${extension}`,
    saved_name: rawAttachment.saved_name || path.basename(localPath || rawAttachment.original_name || `attachment-${attachmentId}${extension}`),
    source_url: rawAttachment.source_url || null,
    local_path: localPath ? toRelativeProjectPath(localPath) : relativeLocalPath,
    local_absolute_path: localPath,
    file_extension: extension || path.extname(localPath || "").toLowerCase(),
    mime_type: rawAttachment.mime_type || detectMimeType(rawAttachment.original_name || rawAttachment.saved_name || localPath || ""),
    size_bytes: Number(rawAttachment.size_bytes || 0) || null,
    download: {
      status: rawAttachment.download?.status || rawAttachment.download_status || (localPath ? "downloaded" : "missing"),
      downloaded_at: rawAttachment.download?.downloaded_at || rawAttachment.downloaded_at || null,
      error: rawAttachment.download?.error || rawAttachment.download_error || null
    },
    extraction: rawAttachment.extraction || {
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
    summary: rawAttachment.summary || {
      status: "pending",
      importance: "general",
      importance_label: "🟡 일반",
      summary: "아직 요약되지 않음",
      relevant_flags: {
        assignment: false,
        exam: false,
        attendance: false,
        live_class: false
      },
      practical_details: [],
      preserved_points: [],
      uncertainties: [],
      smart_alert: null,
      fallback_error: null,
      preview_text: null,
      source_excerpt: null
    },
    drive: rawAttachment.drive || {
      status: "pending",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: null,
      uploaded_at: null,
      error: null,
      reused_existing: false
    },
    notice_key: notice.notice_key || rawAttachment.notice_key || null,
    pipeline_complete: rawAttachment.pipeline_complete === true
  };
}

function splitDriveFolderPath(folderPath) {
  return String(folderPath || "")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function escapeDriveQueryValue(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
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

function buildAttachmentPrompt(notice, attachment, truncatedText) {
  return [
    "이 대학 강의 공지의 첨부파일 텍스트를 분석하여 JSON으로 정리해라.",
    "",
    `과목명: ${notice.subject_name || notice.subject_id || "미상"}`,
    `공지 제목: ${notice.title || "미상"}`,
    `공지 게시일: ${notice.date || "미상"}`,
    `첨부파일명: ${attachment.original_name}`,
    `파일 유형: ${attachment.file_extension || attachment.mime_type || "미상"}`,
    "",
    "출력 JSON 스키마:",
    "{",
    '  "summary": "핵심 요약 2~4문장",',
    '  "relevant_flags": {',
    '    "assignment": true 또는 false,',
    '    "exam": true 또는 false,',
    '    "attendance": true 또는 false,',
    '    "live_class": true 또는 false',
    "  },",
    '  "importance": "important|general",',
    '  "practical_details": ["마감/일정/준비물/제출 형식 등 실질 정보"],',
    '  "preserved_points": ["원문 순서를 최대한 유지한 상세 핵심 사항"],',
    '  "uncertainties": ["불확실하거나 원문 확인이 필요한 항목"],',
    '  "smart_alert": "텔레그램용 1~2문장 요약",',
    '  "source_excerpt": "원문 표현을 최대한 유지한 대표 발췌문"',
    "}",
    "",
    "규칙:",
    "- 첨부 원문을 최대한 빠뜨리지 말고 보존한다.",
    "- preserved_points에는 원문 순서를 최대한 따라 중요한 내용을 8~20개까지 적는다.",
    "- source_excerpt에는 원문 표현을 최대한 유지한 발췌를 충분한 길이로 적는다.",
    "- 과제, 시험, 출석, 참여수업 여부를 실질 내용 기준으로 판단한다.",
    "- 없는 정보는 억지로 만들지 말고 빈 배열 또는 false로 둔다.",
    "- practical_details에는 날짜, 시간, 제출처, 제출형식, 준비물, 유의사항을 우선 반영한다.",
    "- uncertainties에는 OCR 오류 의심, 날짜 미완전, 제출처 미상 같은 항목만 적는다.",
    "- JSON만 출력해라.",
    "",
    "첨부파일 추출 텍스트:",
    truncatedText || "(추출된 텍스트 없음)"
  ].join("\n");
}

function inferRelevantFlagsFromText(text) {
  const source = String(text || "");
  return {
    assignment: ATTACHMENT_RELEVANCE_KEYWORDS.assignment.some((keyword) => source.includes(keyword)),
    exam: ATTACHMENT_RELEVANCE_KEYWORDS.exam.some((keyword) => source.includes(keyword)),
    attendance: ATTACHMENT_RELEVANCE_KEYWORDS.attendance.some((keyword) => source.includes(keyword)),
    live_class: ATTACHMENT_RELEVANCE_KEYWORDS.liveClass.some((keyword) => source.toLowerCase().includes(keyword.toLowerCase()))
  };
}

function buildAttachmentFallback(notice, attachment, extraction, error = null) {
  const previewSource = extraction?.text || extraction?.preview || "";
  const preview = String(previewSource || "").replace(/\s+/g, " ").trim().slice(0, getAttachmentConfig().fallbackPreviewChars);
  const keywordResult = noteGenerator.detectImportanceByKeyword(`${attachment.original_name || ""}\n${previewSource || ""}`, attachment.original_name || notice.title);
  const inferredFlags = inferRelevantFlagsFromText(`${attachment.original_name || ""}\n${previewSource || ""}`);
  const extractionStatus = extraction?.status || "failed";
  const baseSummary = extractionStatus === "unsupported"
    ? `텍스트 추출을 지원하지 않는 첨부파일입니다: ${attachment.original_name}`
    : extractionStatus === "empty"
      ? `첨부파일에서 읽을 수 있는 텍스트가 거의 없었습니다: ${attachment.original_name}`
      : extractionStatus === "failed"
        ? `첨부파일 텍스트 추출에 실패했습니다: ${attachment.original_name}`
        : preview || `${attachment.original_name} 첨부파일의 일부 텍스트만 확보했습니다.`;
  const practicalDetails = [];
  if (attachment.original_name) {
    practicalDetails.push(`파일명: ${attachment.original_name}`);
  }
  if (extraction?.status && extraction.status !== "extracted") {
    practicalDetails.push(`추출 상태: ${extraction.status}`);
  }
  if (preview) {
    practicalDetails.push(`미리보기: ${preview}`);
  }

  return {
    status: error ? "fallback" : "generated",
    importance: keywordResult.isImportant ? "important" : "general",
    importance_label: keywordResult.isImportant ? "🔴 중요" : "🟡 일반",
    summary: baseSummary,
    relevant_flags: inferredFlags,
    practical_details: practicalDetails,
    preserved_points: preview
      ? preview.split(/(?<=[.!?。])/).map((item) => item.trim()).filter(Boolean).slice(0, 12)
      : [],
    uncertainties: [
      extraction?.error || error?.message || "원문 전체 확인 필요"
    ].filter(Boolean),
    smart_alert: preview || `${attachment.original_name} 첨부파일을 확인하세요.`,
    fallback_error: error?.message || extraction?.error || null,
    preview_text: preview || null,
    source_excerpt: preview || null
  };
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

function normalizeSummaryResult(rawSummary = {}, attachment = {}, extraction = {}) {
  const relevantFlags = {
    assignment: rawSummary.relevant_flags?.assignment === true,
    exam: rawSummary.relevant_flags?.exam === true,
    attendance: rawSummary.relevant_flags?.attendance === true,
    live_class: rawSummary.relevant_flags?.live_class === true
  };
  const importance = rawSummary.importance === "important"
    || relevantFlags.assignment
    || relevantFlags.exam
    || relevantFlags.attendance
    || relevantFlags.live_class
    ? "important"
    : "general";
  return {
    status: rawSummary.status || "generated",
    importance,
    importance_label: importance === "important" ? "🔴 중요" : "🟡 일반",
    summary: String(rawSummary.summary || attachment.original_name || "첨부파일 요약 없음").trim(),
    relevant_flags: relevantFlags,
    practical_details: Array.isArray(rawSummary.practical_details) ? rawSummary.practical_details.map((item) => String(item).trim()).filter(Boolean) : [],
    preserved_points: normalizeTextList(rawSummary.preserved_points, 30),
    uncertainties: Array.isArray(rawSummary.uncertainties) ? rawSummary.uncertainties.map((item) => String(item).trim()).filter(Boolean) : [],
    smart_alert: String(rawSummary.smart_alert || rawSummary.summary || attachment.original_name || "첨부파일 확인 필요").trim(),
    fallback_error: rawSummary.fallback_error || null,
    preview_text: rawSummary.preview_text || extraction.preview || null,
    source_excerpt: String(rawSummary.source_excerpt || extraction.preview || "").trim() || null
  };
}

async function summarizeAttachment(notice, attachment, extraction) {
  if (!extraction.text) {
    return buildAttachmentFallback(notice, attachment, extraction);
  }

  const config = getAttachmentConfig();
  const truncated = truncateForLLM(extraction.text, config.llmMaxChars);
  try {
    const sessionId = `autolecture-attachment:${notice.subject_id || "unknown"}:${notice.notice_id || notice.notice_key}:${attachment.attachment_id}`;
    const reply = await noteGenerator.callOpenClaw(buildAttachmentPrompt(notice, attachment, truncated.text), sessionId);
    const parsed = JSON.parse(extractJsonObject(reply));
    return normalizeSummaryResult(parsed, attachment, {
      ...extraction,
      preview: truncated.text.slice(0, config.fallbackPreviewChars)
    });
  } catch (error) {
    return buildAttachmentFallback(notice, attachment, {
      ...extraction,
      preview: truncated.text.slice(0, config.fallbackPreviewChars)
    }, error);
  }
}

async function writeExtractionArtifacts(notice, attachment, extractionResult) {
  const directories = await ensureNoticeDirectories(notice);
  const basename = sanitizeSegment(path.basename(attachment.original_name, path.extname(attachment.original_name)), attachment.attachment_id);
  const textPath = path.join(directories.extractedDir, `${basename}.txt`);
  const metaPath = path.join(directories.extractedDir, `${basename}.json`);

  if (extractionResult.text) {
    await fs.writeFile(textPath, `${extractionResult.text}\n`, "utf8");
  }
  await fs.writeFile(metaPath, `${JSON.stringify(extractionResult, null, 2)}\n`, "utf8");

  return {
    textPath: extractionResult.text ? toRelativeProjectPath(textPath) : null,
    metaPath: toRelativeProjectPath(metaPath)
  };
}

async function extractAttachment(notice, attachment) {
  const localAbsolutePath = attachment.local_absolute_path || resolveAttachmentPath(attachment.local_path);
  if (!localAbsolutePath || !(await pathExists(localAbsolutePath))) {
    return {
      status: "failed",
      extractor: null,
      char_count: 0,
      text: "",
      text_path: null,
      meta_path: null,
      warnings: ["Attachment file missing."],
      error: "Attachment file missing.",
      truncated: false,
      preview: null
    };
  }

  const result = await runExtractText(localAbsolutePath);
  const preview = String(result.text || "").replace(/\s+/g, " ").trim().slice(0, getAttachmentConfig().fallbackPreviewChars) || null;
  const status = !result.ok
    ? (String(result.error?.message || "").includes("Unsupported file type") ? "unsupported" : "failed")
    : result.char_count > 0
      ? "extracted"
      : "empty";
  const artifactPaths = await writeExtractionArtifacts(notice, attachment, result);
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

async function findExistingDriveFile(folderId, fileName) {
  const drive = await driveUploader.getDriveApi();
  const response = await drive.files.list({
    q: [
      `name = '${escapeDriveQueryValue(fileName)}'`,
      `'${escapeDriveQueryValue(folderId)}' in parents`,
      "trashed = false"
    ].join(" and "),
    fields: "files(id, name, mimeType, webViewLink, webContentLink, parents, size)",
    pageSize: 10,
    includeItemsFromAllDrives: false,
    supportsAllDrives: false
  });
  return (response.data.files || [])[0] || null;
}

async function uploadAttachmentToDrive(notice, attachment, options = {}) {
  const localAbsolutePath = attachment.local_absolute_path || resolveAttachmentPath(attachment.local_path);
  if (!localAbsolutePath || !(await pathExists(localAbsolutePath))) {
    return {
      status: "failed",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: null,
      uploaded_at: null,
      error: "Attachment file missing.",
      reused_existing: false
    };
  }

  const config = getAttachmentConfig();
  const folderSegments = [
    ...splitDriveFolderPath(config.driveFolderPath),
    notice.subject_name || notice.subject_id || "미상과목",
    notice.notice_key || buildNoticeKey(notice)
  ];

  if (options.driveMode === "skip") {
    return {
      status: "skipped",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: [settings.google_drive?.root_folder_name, ...folderSegments].filter(Boolean).join("/"),
      uploaded_at: null,
      error: null,
      reused_existing: false
    };
  }

  if (options.driveMode === "dry-run") {
    const dryRun = await driveUploader.buildUploadDryRun({
      filePath: attachment.local_path,
      fileName: attachment.original_name,
      folderPath: folderSegments,
      rootFolderName: settings.google_drive?.root_folder_name
    });
    return {
      status: "dry-run",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: [dryRun.target_root_folder, ...dryRun.target_subfolders].filter(Boolean).join("/"),
      uploaded_at: null,
      error: null,
      reused_existing: false
    };
  }

  try {
    let parentFolderId = null;
    const rootFolderName = settings.google_drive?.root_folder_name || null;
    if (rootFolderName) {
      const rootFolder = await driveUploader.ensureFolder(rootFolderName, null);
      parentFolderId = rootFolder.id;
    }

    const ensuredPath = await driveUploader.ensureFolderPath(folderSegments, parentFolderId);
    const existing = ensuredPath.folderId ? await findExistingDriveFile(ensuredPath.folderId, attachment.original_name) : null;
    if (existing) {
      return {
        status: "uploaded",
        file_id: existing.id,
        url: existing.webViewLink || null,
        web_content_link: existing.webContentLink || null,
        folder_path: [rootFolderName, ...folderSegments].filter(Boolean).join("/"),
        uploaded_at: null,
        error: null,
        reused_existing: true
      };
    }

    const uploaded = await driveUploader.uploadFile({
      filePath: attachment.local_path,
      fileName: attachment.original_name,
      folderPath: folderSegments,
      rootFolderName
    });
    return {
      status: "uploaded",
      file_id: uploaded.file?.id || null,
      url: uploaded.file?.webViewLink || null,
      web_content_link: uploaded.file?.webContentLink || null,
      folder_path: [rootFolderName, ...folderSegments].filter(Boolean).join("/"),
      uploaded_at: new Date().toISOString(),
      error: null,
      reused_existing: false
    };
  } catch (error) {
    return {
      status: "failed",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: [settings.google_drive?.root_folder_name, ...folderSegments].filter(Boolean).join("/"),
      uploaded_at: null,
      error: error.message,
      reused_existing: false
    };
  }
}

function buildAttachmentSectionMarkdown(notice, attachments = []) {
  if (!attachments.length) {
    return "";
  }
  const sections = [
    "## 첨부파일",
    `- 첨부 개수: ${attachments.length}개`
  ];

  for (const attachment of attachments) {
    sections.push("", `### ${attachment.original_name}`);
    sections.push(`- 파일 유형: ${attachment.file_extension || attachment.mime_type || "미상"}`);
    sections.push(`- 다운로드 상태: ${attachment.download?.status || "미상"}`);
    sections.push(`- 추출 상태: ${attachment.extraction?.status || "미상"}`);
    sections.push(`- 요약 상태: ${attachment.summary?.status || "미상"}`);
    sections.push(`- Drive 상태: ${attachment.drive?.status || "미상"}`);
    sections.push(`- 핵심 요약: ${attachment.summary?.summary || attachment.extraction?.preview || "없음"}`);

    if (attachment.summary?.practical_details?.length) {
      sections.push("- 실질 정보:");
      for (const detail of attachment.summary.practical_details) {
        sections.push(`  - ${detail}`);
      }
    }

    if (attachment.summary?.uncertainties?.length) {
      sections.push("- 불확실 항목:");
      for (const item of attachment.summary.uncertainties) {
        sections.push(`  - ${item}`);
      }
    }

    if (attachment.drive?.url) {
      sections.push(`- Drive 링크: ${attachment.drive.url}`);
    }
  }

  return `${sections.join("\n").trim()}\n`;
}

function mergeNoticeMarkdown(notice, baseMarkdown, attachments = []) {
  const attachmentSection = buildAttachmentSectionMarkdown(notice, attachments);
  if (!attachmentSection) {
    return baseMarkdown;
  }
  return `${String(baseMarkdown || "").trim()}\n\n${attachmentSection}`.trimEnd() + "\n";
}

function buildNoticeAttachmentSummary(notice, attachments = []) {
  const config = getAttachmentConfig();
  const importantAttachments = attachments.filter((attachment) => attachment.summary?.importance === "important");
  const ranked = importantAttachments.length ? importantAttachments : attachments;
  const selected = ranked.slice(0, config.telegramMaxItems);
  return {
    total: attachments.length,
    important: importantAttachments.length,
    representative_url: selected.find((attachment) => attachment.drive?.url)?.drive?.url || attachments.find((attachment) => attachment.drive?.url)?.drive?.url || null,
    items: selected.map((attachment) => ({
      file_name: attachment.original_name,
      summary: attachment.summary?.smart_alert || attachment.summary?.summary || attachment.extraction?.preview || "첨부파일 확인 필요",
      drive_url: attachment.drive?.url || null,
      importance: attachment.summary?.importance || "general"
    }))
  };
}

async function processNoticeAttachments(notice, options = {}) {
  const attachments = Array.isArray(notice.attachments) ? notice.attachments.map((attachment) => normalizeAttachmentRecord(attachment, notice)) : [];
  const processedAttachments = [];
  for (const attachment of attachments) {
    const next = { ...attachment };
    if (next.download.status !== "downloaded") {
      next.extraction = {
        ...next.extraction,
        status: "skipped",
        error: next.download.error || "Attachment was not downloaded."
      };
      next.summary = buildAttachmentFallback(notice, next, next.extraction);
      next.drive = {
        ...next.drive,
        status: "skipped",
        error: next.download.error || "Attachment was not downloaded."
      };
      next.pipeline_complete = true;
      processedAttachments.push(next);
      continue;
    }

    next.extraction = await extractAttachment(notice, next);
    next.summary = await summarizeAttachment(notice, next, next.extraction);
    next.drive = await uploadAttachmentToDrive(notice, next, options);
    next.pipeline_complete = next.drive.status !== "failed";
    processedAttachments.push(next);
  }

  const attachmentSummary = buildNoticeAttachmentSummary(notice, processedAttachments);
  return {
    attachments: processedAttachments.map(({ local_absolute_path, ...attachment }) => attachment),
    attachment_count: processedAttachments.length,
    attachment_summary: attachmentSummary,
    attachments_complete: processedAttachments.every((attachment) => attachment.pipeline_complete !== false)
  };
}

function buildTelegramAttachmentLines(notice) {
  const attachmentSummary = notice.attachment_summary || buildNoticeAttachmentSummary(notice, notice.attachments || []);
  if (!attachmentSummary.total) {
    return [];
  }
  const lines = [`📎 첨부 ${attachmentSummary.total}개`];
  for (const item of attachmentSummary.items) {
    lines.push(`- ${item.file_name}: ${item.summary}`);
  }
  if (attachmentSummary.representative_url) {
    lines.push(`🔗 Drive: ${attachmentSummary.representative_url}`);
  }
  return lines;
}

module.exports = {
  buildNoticeAttachmentSummary,
  buildNoticeKey,
  buildTelegramAttachmentLines,
  ensureNoticeDirectories,
  getAttachmentConfig,
  mergeNoticeMarkdown,
  normalizeAttachmentRecord,
  processNoticeAttachments,
  toRelativeProjectPath
};
