const fs = require("fs/promises");
const path = require("path");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const reportGenerator = require(path.join(__dirname, "..", "modules", "report_generator.js"));

const projectRoot = path.resolve(__dirname, "..");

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

function parseBooleanOption(value, defaultValue = false) {
  if (value == null || value === "") {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "y", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "n", "off"].includes(normalized)) {
    return false;
  }
  return defaultValue;
}

function parseCommaSeparated(value) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function resolveProjectPath(relativeOrAbsolutePath) {
  if (!relativeOrAbsolutePath) {
    return null;
  }
  return path.isAbsolute(relativeOrAbsolutePath)
    ? relativeOrAbsolutePath
    : path.resolve(projectRoot, relativeOrAbsolutePath);
}

async function loadInputCache(cachePath) {
  const resolvedPath = resolveProjectPath(cachePath);
  if (!resolvedPath) {
    return {};
  }
  return JSON.parse(await fs.readFile(resolvedPath, "utf8"));
}

async function writeOutputCache(cachePath, payload) {
  const resolvedPath = resolveProjectPath(cachePath);
  if (!resolvedPath) {
    return null;
  }
  await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
  await fs.writeFile(resolvedPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return resolvedPath;
}

function defaultSubjectCachePath() {
  return path.resolve(projectRoot, 'data', 'temp', 'current_assignment_subjects.json');
}

function normalizeSelectionValue(value) {
  return String(value || '').trim();
}

function resolveSubjectSelection(value, inputCache) {
  const selection = normalizeSelectionValue(value);
  if (!selection) {
    return null;
  }
  const subjects = Array.isArray(inputCache?.subjects) ? inputCache.subjects : [];
  if (/^\d+$/.test(selection)) {
    const index = Number(selection) - 1;
    return subjects[index] || null;
  }
  return subjects.find((subject) => subject.subject_id === selection || subject.subject_name === selection || subject.notice_title === selection) || null;
}

function mergeTopicSelection(args, inputCache) {
  if (inputCache?.topic) {
    return inputCache.topic;
  }
  if (inputCache?.selected_topic) {
    return inputCache.selected_topic;
  }
  if (args["topic-id"] || args.topic) {
    return {
      topic_id: args["topic-id"] || null,
      title: args.topic || args["topic-title"] || args.topic,
      rationale: args["topic-reason"] || "사용자 선택 주제",
      keywords: parseCommaSeparated(args.keywords),
      source_refs: parseCommaSeparated(args.sources)
    };
  }
  return null;
}

function buildMetadata(args, inputCache, subjectName, topicTitle) {
  const cached = inputCache?.metadata || {};
  return {
    school_name: args["school-name"] || cached.school_name || settings.report?.default_school_name || "숭실사이버대학교",
    subject_name: args["subject-name"] || cached.subject_name || subjectName || "",
    student_id: args["student-id"] || cached.student_id || "",
    student_name: args["student-name"] || cached.student_name || "",
    professor_name: args["professor-name"] || cached.professor_name || "",
    submission_date: args["submission-date"] || cached.submission_date || "",
    topic_title: topicTitle || cached.topic_title || ""
  };
}

function buildAssignmentBriefSelection(args, inputCache, selectedSubject = null) {
  return inputCache.assignment_brief || selectedSubject?.assignment_brief || {
    notice_id: args['notice-id'] || null,
    assignment_type: args['assignment-type'] || null
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const inputCache = args["input-cache"] ? await loadInputCache(args["input-cache"]) : {};
  const listSubjects = parseBooleanOption(args["list-subjects"], false);
  const describeSubject = parseBooleanOption(args["describe-subject"], false);
  const listTopics = parseBooleanOption(args["list-topics"], false);
  const draftMode = String(args["draft-mode"] || inputCache.draft_mode || "local").trim().toLowerCase();
  const sendTelegram = parseBooleanOption(args["send-telegram"], false);
  const dryRun = parseBooleanOption(args["dry-run"], false);
  const useSampleMetadata = parseBooleanOption(args["use-sample-metadata"], false);
  const webUrls = inputCache.web_urls || parseCommaSeparated(args["web-url"]);
  const outputFormat = String(args["output-format"] || inputCache.output_format || "docx").trim().toLowerCase();

  if (listSubjects) {
    const result = await reportGenerator.listReportableSubjects();
    const outputCache = await writeOutputCache(args["cache-path"] || defaultSubjectCachePath(), result);
    console.log(JSON.stringify({
      ok: true,
      selection_required: true,
      ...result,
      cache_path: outputCache ? reportGenerator.toRelativeProjectPath(outputCache) : null
    }, null, 2));
    return;
  }

  if (describeSubject) {
    const selected = resolveSubjectSelection(args['subject-selection'], inputCache);
    const subjectId = args["subject-id"] || selected?.subject_id || inputCache.subject_id || "";
    if (!subjectId) {
      throw new Error("--describe-subject=true requires --subject-id or --subject-selection with --input-cache");
    }
    const result = await reportGenerator.describeAssignmentSubject(subjectId);
    const outputCache = await writeOutputCache(args["cache-path"], result);
    console.log(JSON.stringify({
      ok: true,
      ...result,
      cache_path: outputCache ? reportGenerator.toRelativeProjectPath(outputCache) : null
    }, null, 2));
    return;
  }

  const selected = resolveSubjectSelection(args['subject-selection'], inputCache);
  const subjectId = args["subject-id"] || selected?.subject_id || inputCache.subject_id || inputCache.metadata?.subject_id || "";
  if (!subjectId) {
    throw new Error("Usage: node scripts/generate_report_draft.js --subject-id=subj_01 [--list-topics=true|--topic-id=... --topic=...] or --list-subjects=true");
  }

  if (listTopics) {
    const result = await reportGenerator.generateTopicCandidates({
      subjectId,
      limit: Number(args.limit || settings.report?.topic_candidate_limit || 5)
    });
    const outputCache = await writeOutputCache(args["cache-path"], result);
    console.log(JSON.stringify({
      ok: true,
      selection_required: true,
      ...result,
      cache_path: outputCache ? reportGenerator.toRelativeProjectPath(outputCache) : null
    }, null, 2));
    return;
  }

  const topic = mergeTopicSelection(args, inputCache);
  const assignmentBrief = buildAssignmentBriefSelection(args, inputCache, selected);
  const metadata = buildMetadata(args, inputCache, inputCache.subject_name || settings.subjects?.find((subject) => subject.id === subjectId)?.name || "", topic?.title || "");
  const result = await reportGenerator.generateReportDraft({
    subjectId,
    topic,
    assignmentBrief,
    metadata,
    webUrls,
    draftMode,
    sendTelegram,
    useSampleMetadata,
    outputFormat
  });

  if (result.ok && draftMode === "telegram" && sendTelegram) {
    const sendResult = await reportGenerator.sendReportDocument({
      docxPath: outputFormat === 'hwpx' ? result.hwpx_path : result.docx_path,
      subjectName: result.metadata.subject_name,
      topicTitle: result.topic.title,
      dryRun,
      sendResultPath: path.join(path.dirname(resolveProjectPath(outputFormat === 'hwpx' ? result.hwpx_path : result.docx_path)), "send_result.json")
    });
    result.telegram_result = sendResult;
  }

  const outputCache = await writeOutputCache(args["cache-path"], result);
  console.log(JSON.stringify({
    ...result,
    cache_path: outputCache ? reportGenerator.toRelativeProjectPath(outputCache) : null
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}
