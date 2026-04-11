const fs = require("fs/promises");
const path = require("path");
const { promisify } = require("util");
const { execFile } = require("child_process");

const settings = require(path.join(__dirname, "config_loader.js"));
const state = require(path.join(__dirname, "state_manager.js"));
const telegram = require(path.join(__dirname, "telegram_handler.js"));
const weekDetector = require(path.join(__dirname, "week_detector.js"));
const { readCookiesFile, filterValidCookies, hasValidSession } = require(path.join(__dirname, "cookie_utils.js"));
const { SessionExpiredError, runPlayback, ensureAuthenticatedSession } = require(path.join(__dirname, "..", "scripts", "play_lectures.js"));
const { runDownloadBatch } = require(path.join(__dirname, "..", "scripts", "download_audio.js"));
const { buildCalendarRegistrationTelegramMessage, runNoticeCollection } = require(path.join(__dirname, "..", "scripts", "collect_notices.js"));
const { runMaterialCollection } = require(path.join(__dirname, "..", "scripts", "collect_materials.js"));
const laneScheduler = require(path.join(__dirname, "lane_scheduler.js"));
const { cleanupWeekArtifacts } = require(path.join(__dirname, "file_cleanup.js"));
const { generateLectureNote, validateMarkdown } = require(path.join(__dirname, "note_generator.js"));
const { uploadNoteHierarchy, uploadSchedulerReport } = require(path.join(__dirname, "notion_uploader.js"));
const { resolveDataDir, resolveDataFile, resolveSettingsPath } = require(path.join(__dirname, "profile_manager.js"));
const profileManager = require(path.join(__dirname, "profile_manager.js"));
const portalDetector = require(path.join(__dirname, "portal_detector.js"));
const driftChecker = require(path.join(__dirname, "drift_checker.js"));

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(__dirname, "..");
const reportsDir = resolveDataDir("reports");
const logsDir = resolveDataDir("logs");
const audioRoot = resolveSettingsPath(settings.whisper.audio_dir);
const transcriptRoot = resolveSettingsPath(settings.whisper.transcript_dir);
const notesRoot = resolveDataDir("notes");
const latestWeeklyReportPath = resolveDataFile("reports/latest_weekly_report.json");
const latestNoticeSummaryPath = resolveDataFile("reports/latest_notice_summary.json");
const latestMaterialsSummaryPath = resolveDataFile("reports/latest_materials_summary.json");
const expectedLectureCount = (settings.subjects?.length || 0) * (settings.course?.lectures_per_week || 0);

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

function formatDuration(durationMs) {
  const totalSeconds = Math.max(0, Math.round(Number(durationMs || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}시간 ${minutes}분`;
  }
  return `${minutes}분 ${seconds}초`;
}

function weekDir(weekNo) {
  return `w${String(weekNo).padStart(2, "0")}`;
}

function notionPageUrl(pageId) {
  return pageId ? `https://notion.so/${pageId}` : null;
}

function parseTranscriptIdentity(transcriptPath) {
  const relativePath = path.relative(transcriptRoot, transcriptPath).replace(/\\/g, "/");
  const match = relativePath.match(/^(subj_\d+)\/w\d+\/lec(\d+)\.json$/);
  return {
    subjectId: match?.[1] || null,
    lectureNo: match?.[2] ? Number(match[2]) : null
  };
}

function formatDryRunUrl(url) {
  return url ? `${url} (루트 페이지)` : "미설정";
}

function simulationSuffix(dryRun, label = "시뮬레이션 예상값") {
  return dryRun ? ` (${label})` : "";
}

function createStageFailureResult(stage, error, fallback = {}) {
  return {
    ok: false,
    stage,
    error: error.message,
    ...fallback
  };
}

function buildAuthenticationPolicyNote() {
  return "예약 실행도 쿠키 만료 시 로그인 절차로 자동 진입합니다. 카카오 인증 요청이 오면 제한 시간 안에 승인하면 같은 실행이 계속 진행되고, 인증이 완료되지 않으면 실패 리포트를 남기고 종료합니다.";
}

function shouldAllowSchedulerAutoLogin(options = {}) {
  if (options.allowAutoLogin === false) {
    return false;
  }
  return settings.auth?.allow_scheduler_auto_login !== false;
}

function buildWeekDetectionInfo(weekDecision = {}, dryRun = false) {
  const source = weekDecision?.source || "unknown";

  if (source === "auto-detected") {
    return {
      source,
      status: "✅ 자동 감지",
      detail: `${weekDecision.weekNo}주차 자동 감지`,
      warning: null
    };
  }

  if (source === "manual") {
    return {
      source,
      status: "ℹ️ 수동 지정",
      detail: `${weekDecision.weekNo}주차 수동 지정`,
      warning: null
    };
  }

  if (source === "dry-run-fallback") {
    return {
      source,
      status: "ℹ️ 드라이런 상태값",
      detail: `드라이런은 runtime current_week=${weekDecision.weekNo} 사용`,
      warning: null
    };
  }

  if (source === "state-fallback") {
    const reason = weekDecision.error || "세션 확보 실패";
    return {
      source,
      status: "⚠️ 상태값 fallback",
      detail: `자동 주차 감지 실패: ${reason}`,
      warning: `자동 주차 감지 실패: ${reason}. state.json current_week=${weekDecision.weekNo} 사용`
    };
  }

  if (source === "settings-fallback") {
    const reason = weekDecision.error || "세션 확보 실패";
    return {
      source,
      status: "⚠️ 설정값 fallback",
      detail: `자동 주차 감지 실패: ${reason}`,
      warning: `자동 주차 감지 실패: ${reason}. settings.json current_week=${weekDecision.weekNo} 사용`
    };
  }

  if (source === "schedule-fallback") {
    const reason = weekDecision.error || "세션 확보 실패";
    return {
      source,
      status: "⚠️ 일정표 fallback",
      detail: `자동 주차 감지 실패: ${reason}. 캐시 일정표 기준 ${weekDecision.weekNo}주차 사용`,
      warning: `자동 주차 감지 실패: ${reason}. full_schedule.json 기준 ${weekDecision.weekNo}주차 사용`
    };
  }

  if (dryRun) {
    return {
      source,
      status: "ℹ️ 드라이런",
      detail: `드라이런 실행 (${weekDecision.weekNo}주차)`,
      warning: null
    };
  }

  return {
    source,
    status: "⚠️ 감지 상태 미상",
    detail: weekDecision.error || "주차 감지 상태를 확인하지 못했습니다.",
    warning: weekDecision.error || "주차 감지 상태를 확인하지 못했습니다."
  };
}

async function readJsonOrFallback(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

async function createBaseReportData({
  weekNo,
  reportDate,
  startedAt,
  endedAt,
  dryRun,
  weekDecision
}) {
  const resolvedWeekNo = Number.isFinite(Number(weekNo)) && Number(weekNo) > 0
    ? Number(weekNo)
    : Number(await state.getCurrentWeek(1) || 1);
  const resolvedEndedAt = endedAt || startedAt;
  const weekDetection = buildWeekDetectionInfo(weekDecision, dryRun);

  return {
    weekNo: resolvedWeekNo,
    reportDate,
    startedAtLabel: toLocalLabel(startedAt),
    endedAtLabel: toLocalLabel(resolvedEndedAt),
    elapsedMs: Math.max(0, resolvedEndedAt.getTime() - startedAt.getTime()),
    login_label: "미실행",
    playback_result: {
      ok: false,
      weekNo: resolvedWeekNo,
      totalPlayedCount: 0,
      totalSkippedCount: 0,
      totalFailedCount: 0,
      failures: [],
      missingLectures: [],
      elapsedMs: 0,
      runLogPath: null
    },
    playback_verified: {
      count: 0,
      details: []
    },
    audio_verified: {
      count: 0,
      validCount: 0
    },
    transcript_verified: {
      count: 0,
      validCount: 0
    },
    note_verified: {
      count: 0,
      validCount: 0
    },
    notion_count: 0,
    notion_verified: {
      expected: expectedLectureCount,
      verified: 0,
      ok: false
    },
    notice_result: {
      ok: false,
      newNoticeCount: 0,
      importantCount: 0,
      noticesPageUrl: null,
      calendarSummary: [],
      calendarResults: []
    },
    notice_summary: {
      items: []
    },
    material_result: {
      ok: false,
      newMaterialCount: 0,
      materialsPageUrl: null,
      collected: []
    },
    material_summary: {
      items: []
    },
    calendar_created_count: 0,
    lecture_failures: [],
    note_failures: [],
    notice_failures: [],
    material_failures: [],
    cleanup_result: {
      summary: "미실행"
    },
    cleanup_failures: [],
    download_failures: [],
    whisper_failures: [],
    stage_failures: [],
    failures: [],
    notes_url: null,
    notice_url: null,
    materials_url: null,
    next_run_label: `${Math.min(resolvedWeekNo + 1, settings.course.total_weeks)}주차 (${settings.schedule.cron_description})`,
    laneTimings: null,
    status: "failed",
    status_level: "failed",
    status_label: "실패",
    playback_label: buildChecklistLabel(0, expectedLectureCount),
    download_label: buildChecklistLabel(0, expectedLectureCount),
    transcript_label: buildChecklistLabel(0, expectedLectureCount),
    note_label: buildChecklistLabel(0, expectedLectureCount),
    notion_label: buildChecklistLabel(0, expectedLectureCount),
    notice_label: "미실행",
    calendar_label: "미실행",
    cleanup_label: "미실행",
    dryRun,
    partialFailure: Boolean(weekDetection.warning),
    stages: {
      notices: {
        status: "skipped",
        checked_count: 0,
        success_count: 0,
        fail_count: 0,
        skipped_count: 0,
        new_count: 0,
        important_count: 0
      },
      materials: {
        status: "skipped",
        checked_count: 0,
        success_count: 0,
        fail_count: 0,
        skipped_count: 0,
        new_count: 0
      },
      calendar: {
        status: "not_run",
        created: 0,
        duplicate_skipped: 0,
        not_applied: 0,
        not_run: 1,
        new_count: 0
      }
    },
    report_url: null,
    week_detection_source: weekDetection.source,
    week_detection_status: weekDetection.status,
    week_detection_detail: weekDetection.detail,
    week_detection_warning: weekDetection.warning,
    authentication_policy: buildAuthenticationPolicyNote(),
    fatal_stage: null,
    fatal_error: null
  };
}

async function runOptionalStage({
  stage,
  stageLabel,
  weekNo,
  dryRun,
  runner,
  fallback,
  logPayload = {}
}) {
  await logStage(stage, "entered", { weekNo, ...logPayload });
  await updateState({ current_stage: stage }, dryRun);

  try {
    const result = await runner();
    await logStage(stage, "completed", { ...result, ...logPayload });
    return result;
  } catch (error) {
    const failure = createStageFailureResult(stage, error, fallback(error));
    await logStage(stage, "failed", { ...failure, ...logPayload });
    await updateState({ last_error: `${stage}: ${error.message}` }, dryRun);
    await telegram.send(`⚠️ ${stageLabel} 실패: ${error.message}\n다음 단계로 넘어갑니다.`, { dryRun });
    return failure;
  }
}

function getLaneTimingStats(reportData = {}) {
  const laneTimings = reportData.laneTimings || {};
  const playbackMs = Number(laneTimings.playback?.elapsed_ms || 0);
  const workerMs = Number(laneTimings.worker?.elapsed_ms || 0);
  const totalMs = Number(laneTimings.total_ms || 0);
  const overlapMs = Math.max(0, (playbackMs + workerMs) - totalMs);

  return {
    totalMs,
    playbackMs,
    workerMs,
    overlapMs
  };
}

async function logStage(stage, status, payload = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    stage,
    status,
    ...payload
  };
  await fs.mkdir(logsDir, { recursive: true });
  const logPath = path.join(logsDir, `orchestrator_${new Date().toISOString().slice(0, 10)}.jsonl`);
  await fs.appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  console.log(JSON.stringify(entry));
}

async function updateState(patch, dryRun) {
  if (dryRun) {
    return;
  }
  await state.update(patch);
}

async function updateLaneState(laneKey, patch, dryRun) {
  if (dryRun) {
    return;
  }
  await state.updateLane(laneKey, patch);
}

async function persistCurrentWeek(currentWeek, dryRun) {
  const nextWeek = Number(currentWeek);
  if (dryRun) {
    return nextWeek;
  }
  await state.update({ current_week: nextWeek });
  return nextWeek;
}

async function updateCurrentWeek(currentWeek, dryRun) {
  await persistCurrentWeek(currentWeek, dryRun);
}

function notionUploadLogPath(weekNo) {
  return path.join(logsDir, `notion_upload_week${String(weekNo).padStart(2, "0")}.json`);
}

async function writeNotionUploadLog(weekNo, results) {
  await fs.mkdir(logsDir, { recursive: true });
  await fs.writeFile(notionUploadLogPath(weekNo), `${JSON.stringify({
    ok: results.every((entry) => entry.ok !== false),
    count: results.length,
    results
  }, null, 2)}\n`, "utf8");
}

async function verifyNotionUpload(weekNo, expectedCount) {
  const log = JSON.parse(await fs.readFile(notionUploadLogPath(weekNo), "utf8").catch(() => "{\"results\":[]}"));
  let verified = 0;
  for (const entry of log.results || []) {
    if (entry.lecture_page_url && entry.ok !== false) {
      verified += 1;
    }
  }
  return {
    expected: expectedCount,
    verified,
    ok: verified >= expectedCount
  };
}

async function resolveWeekNo(explicitWeekNo) {
  return state.getCurrentWeek(explicitWeekNo);
}

function formatDetectedOpenDate(openDate) {
  if (!openDate) {
    return null;
  }
  const date = new Date(openDate);
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  return `${month}/${day}`;
}

async function determineCurrentWeek(options = {}) {
  const explicitWeekNo = Number(options.explicitWeekNo);
  const dryRun = options.dryRun === true;

  if (Number.isFinite(explicitWeekNo) && explicitWeekNo > 0) {
    return {
      weekNo: explicitWeekNo,
      source: "manual"
    };
  }

  if (dryRun) {
    return {
      weekNo: await resolveWeekNo(undefined),
      source: "dry-run-fallback"
    };
  }

  let session;
  try {
    session = await ensureAuthenticatedSession({ allowAutoLogin: shouldAllowSchedulerAutoLogin(options) });
    const detected = await weekDetector.detectCurrentWeek(session.page);
    const currentWeek = await state.getCurrentWeek();
    await weekDetector.collectFullSchedule(session.page).catch((error) => {
      console.warn(`Full schedule collection skipped: ${error.message}`);
    });

    if (detected.weekNo !== currentWeek) {
      await updateCurrentWeek(detected.weekNo, false);
      const openDateLabel = formatDetectedOpenDate(detected.openDate);
      await telegram.send(`📅 현재 주차 자동 감지: ${detected.weekNo}주차${openDateLabel ? ` (오픈일: ${openDateLabel})` : ""}`);
    }

    return {
      ...detected,
      source: "auto-detected"
    };
  } catch (error) {
    const failureReason = error instanceof SessionExpiredError
      ? "유효한 쿠키 세션이 없어 자동 주차 감지를 즉시 완료하지 못했습니다. 로그인 절차 또는 카카오 인증이 끝난 뒤 다시 시도됩니다."
      : error.message;
    try {
      const cachedWeek = await weekDetector.detectCurrentWeekFromFullSchedule();
      const fallbackWeek = Number(cachedWeek.weekNo);
      const currentWeek = await state.getCurrentWeek();
      if (fallbackWeek > 0 && fallbackWeek !== currentWeek) {
        await updateCurrentWeek(fallbackWeek, false);
      }
      console.warn(`주차 자동 감지 실패, full_schedule.json 값 사용: ${fallbackWeek} (${failureReason})`);
      return {
        ...cachedWeek,
        weekNo: fallbackWeek,
        source: "schedule-fallback",
        error: failureReason
      };
    } catch (scheduleError) {
      const currentState = await state.load();
      const fallbackSource = state.resolveWeekNumber(currentState.current_week) ? "state-fallback" : "settings-fallback";
      const fallbackWeek = await state.getCurrentWeek();
      const fallbackLabel = fallbackSource === "state-fallback" ? "state.json" : "settings.json";
      const scheduleFailureReason = scheduleError instanceof Error ? scheduleError.message : String(scheduleError);
      console.warn(`주차 자동 감지 실패, ${fallbackLabel} 값 사용: ${fallbackWeek} (${failureReason}; cached schedule fallback failed: ${scheduleFailureReason})`);
      return {
        weekNo: fallbackWeek,
        source: fallbackSource,
        error: `${failureReason}; cached schedule fallback failed: ${scheduleFailureReason}`
      };
    }
  } finally {
    await session?.context?.close().catch(() => {});
  }
}

async function verifyLoginStage(dryRun, options = {}) {
  if (dryRun) {
    return { ok: true, label: "DRY-RUN" };
  }
  const savedCookies = filterValidCookies(await readCookiesFile(resolveDataFile("cookies.json")));
  try {
    const session = await ensureAuthenticatedSession({ allowAutoLogin: shouldAllowSchedulerAutoLogin(options) });
    await session.context.close().catch(() => {});
    return {
      ok: true,
      label: "성공",
      saved_cookie_count: savedCookies.length,
      saved_session_cookie: hasValidSession(savedCookies)
    };
  } catch (error) {
    if (error instanceof SessionExpiredError) {
      const sessionState = hasValidSession(savedCookies)
        ? "세션 쿠키는 있지만 LMS가 거부했습니다"
        : "유효한 세션 쿠키가 없습니다";
      throw new Error(`자동 로그인 절차를 완료하지 못해 실행을 중단합니다. 카카오 인증 요청이 왔다면 제한 시간 안에 승인한 뒤 다시 확인하세요. (${sessionState})`);
    }
    throw error;
  }
}

function formatDriftValue(value) {
  if (value == null) {
    return "(none)";
  }
  if (Array.isArray(value)) {
    return value.map((entry) => entry?.name || entry?.id || String(entry)).join(", ") || "(none)";
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

async function runPortalDetectionStage({ dryRun, allowAutoLogin, weekNo }) {
  if (dryRun) {
    return { skipped: true, reason: "dry-run" };
  }

  const activeProfileId = profileManager.getActiveProfileId();
  const profileConfig = profileManager.getProfileConfig(activeProfileId);
  const previousDiscovered = profileManager.loadDiscovered(activeProfileId) || {};
  let session;

  try {
    session = await ensureAuthenticatedSession({ allowAutoLogin });
    const detected = await portalDetector.detectAll(session.page);
    const drift = driftChecker.checkDrift(detected, {
      ...profileConfig,
      discovered: previousDiscovered
    });
    const autoUpdate = driftChecker.applyAutoUpdates(detected, {
      ...profileConfig,
      discovered: previousDiscovered
    });

    await profileManager.saveDiscovered(activeProfileId, {
      ...autoUpdate.updatedProfile,
      user: {
        ...(autoUpdate.updatedProfile.user || {}),
        studentId: detected.user?.studentId || autoUpdate.updatedProfile.user?.studentId || null
      },
      subjects: detected.subjects || autoUpdate.updatedProfile.subjects || null,
      term: detected.term || autoUpdate.updatedProfile.term || null,
      week: detected.week || autoUpdate.updatedProfile.week || null,
      detected_at: detected.detected_at
    });

    if (drift.hasDrift) {
      const summary = drift.drifts.map((entry) => (
        `- ${entry.field}: ${formatDriftValue(entry.expected)} -> ${formatDriftValue(entry.actual)} [${entry.action}]`
      )).join("\n");
      await telegram.send([`⚠️ 프로필 drift 감지 (${activeProfileId})`, summary].join("\n"));
    }

    return {
      skipped: false,
      activeProfileId,
      detected,
      drift,
      autoUpdatedFields: autoUpdate.changedFields,
      weekNo
    };
  } finally {
    await session?.context?.close().catch(() => {});
  }
}

async function runWhisperStage(weekNo, dryRun) {
  if (dryRun) {
    return { ok: true, dryRun: true };
  }
  const pythonPath = path.join(projectRoot, ".venv", "bin", "python");
  const scriptPath = path.join(projectRoot, "scripts", "whisper_batch.py");
  const args = [
    scriptPath,
    `--audio-root=${audioRoot}`,
    `--output-root=${transcriptRoot}`,
    `--week=${weekNo}`,
    `--model=${settings.whisper.model}`,
    `--language=${settings.whisper.language}`,
    `--device=${settings.whisper.device}`,
    `--batch-size=${settings.whisper.batch_size}`
  ];
  const { stdout } = await execFileAsync(pythonPath, args, {
    cwd: projectRoot,
    maxBuffer: 10 * 1024 * 1024
  });
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { ok: true };
  }
  const lastLine = trimmed.split(/\n/).filter(Boolean).pop();
  try {
    return JSON.parse(lastLine);
  } catch (error) {
    return { ok: true, raw: trimmed };
  }
}

async function collectLectureFiles(rootDir, weekNo, extension) {
  const files = [];
  for (const subject of settings.subjects || []) {
    const targetDir = path.join(rootDir, subject.id, weekDir(weekNo));
    const entries = await fs.readdir(targetDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(extension)) {
        files.push(path.join(targetDir, entry.name));
      }
    }
  }
  return files.sort();
}

async function generateAndUploadNotes(weekNo, options = {}) {
  const dryRun = options.dryRun === true;
  const stageTimeoutMs = Number(options.stageTimeoutMs || settings.llm?.notes_stage_timeout_ms || 1800000);
  const noteGenerationTimeoutMs = Number(options.noteGenerationTimeoutMs || settings.llm?.note_generation_timeout_ms || 180000);
  const notionUploadTimeoutMs = Number(options.notionUploadTimeoutMs || settings.notion?.note_upload_timeout_ms || 120000);
  if (dryRun) {
    const allNotesUrl = notionPageUrl(settings.notion?.notes_root_page_id);
    const uploadResults = [];
    for (const subject of settings.subjects || []) {
      const lines = [`📖 [${subject.name}] ${weekNo}주차 강의노트 생성 완료`];
      for (let lectureNo = 1; lectureNo <= settings.course.lectures_per_week; lectureNo += 1) {
        lines.push(`- ${lectureNo}강: ${weekNo}주차 ${lectureNo}강 (시뮬레이션 - 실제 생성 시 제목과 글자수 표시)`);
        uploadResults.push({
          ok: true,
          subject_id: subject.id,
          subject_name: subject.name,
          lecture_no: lectureNo,
          lecture_title: `${weekNo}주차 ${lectureNo}강 (시뮬레이션)`,
          char_count: null,
          note_path: null,
          lecture_page_url: allNotesUrl,
          dry_run: true
        });
      }
      lines.push(`🔗 Notion: ${formatDryRunUrl(allNotesUrl)}`);
      await telegram.send(lines.join("\n"), { dryRun: true });
    }

    await telegram.send(`📚 ${weekNo}주차 전 과목 강의노트 Notion 업로드 완료 (${expectedLectureCount}개${simulationSuffix(true)})\n🔗 ${formatDryRunUrl(allNotesUrl)}`, { dryRun: true });
    return {
      ok: true,
      successCount: expectedLectureCount,
      failureCount: 0,
      failures: [],
      notesUrl: allNotesUrl,
      uploadResults,
      bySubject: (settings.subjects || []).map((subject) => ({
        subjectId: subject.id,
        subjectName: subject.name,
        lectureCount: settings.course.lectures_per_week,
        weekPageUrl: allNotesUrl,
        lecturePages: Array.from({ length: settings.course.lectures_per_week }, (_, index) => ({
          lectureNo: index + 1,
          lectureTitle: `${weekNo}주차 ${index + 1}강 (시뮬레이션)`,
          charCount: null,
          lecturePageUrl: allNotesUrl
        }))
      }))
    };
  }

  const transcriptFiles = await collectLectureFiles(transcriptRoot, weekNo, ".json");
  const stageDeadlineAt = Date.now() + stageTimeoutMs;
  const priorUploadLog = await readJsonOrFallback(notionUploadLogPath(weekNo), { results: [] });
  const priorSuccessfulUploads = new Map(
    (priorUploadLog.results || [])
      .filter((entry) => entry.ok !== false && entry.subject_id && entry.lecture_no && entry.lecture_page_url)
      .map((entry) => [buildLectureKey(entry.subject_id, entry.lecture_no), entry])
  );
  const subjectBuckets = new Map();
  let successCount = 0;
  const failures = [];
  const uploadResults = [];

  for (let index = 0; index < transcriptFiles.length; index += 1) {
    const transcriptPath = transcriptFiles[index];
    if (Date.now() > stageDeadlineAt) {
      for (const pendingTranscriptPath of transcriptFiles.slice(index)) {
        failures.push({ transcriptPath: pendingTranscriptPath, error: `Notes stage timed out after ${stageTimeoutMs}ms` });
        uploadResults.push({ ok: false, transcript_path: pendingTranscriptPath, error: `Notes stage timed out after ${stageTimeoutMs}ms` });
      }
      break;
    }

    const relative = path.relative(transcriptRoot, transcriptPath).replace(/\.json$/, ".md");
    const outputPath = path.join(notesRoot, relative);
    const { subjectId: cachedSubjectId, lectureNo: cachedLectureNo } = parseTranscriptIdentity(transcriptPath);
    const cachedUpload = cachedSubjectId && cachedLectureNo
      ? priorSuccessfulUploads.get(buildLectureKey(cachedSubjectId, cachedLectureNo))
      : null;

    if (cachedUpload) {
      const existingMarkdown = await fs.readFile(outputPath, "utf8").catch(() => null);
      const subject = settings.subjects.find((entry) => entry.id === cachedSubjectId);
      if (existingMarkdown && validateMarkdown(existingMarkdown).ok && subject) {
        if (!subjectBuckets.has(cachedSubjectId)) {
          subjectBuckets.set(cachedSubjectId, {
            subject,
            lectures: [],
            weekPageUrl: cachedUpload.week_page_url || notionPageUrl(settings.notion?.notes_root_page_id)
          });
        }
        const bucket = subjectBuckets.get(cachedSubjectId);
        bucket.weekPageUrl = cachedUpload.week_page_url || bucket.weekPageUrl;
        bucket.lectures.push({
          metadata: {
            subject: cachedSubjectId,
            lecture: cachedLectureNo
          },
          lectureTitle: cachedUpload.lecture_title || `${weekNo}주차 ${cachedLectureNo}강`,
          lectureTopic: cachedUpload.lecture_title || `${weekNo}주차 ${cachedLectureNo}강`,
          characterCount: existingMarkdown.length,
          lecturePageUrl: cachedUpload.lecture_page_url,
          outputPath
        });
        uploadResults.push({
          ...cachedUpload,
          ok: true,
          note_path: outputPath,
          skipped_upload: true
        });
        successCount += 1;
        continue;
      }
    }

    try {
      const remainingStageMs = stageDeadlineAt - Date.now();
      const result = await generateLectureNote({
        transcriptPath,
        outputPath,
        timeoutMs: Math.max(1000, Math.min(noteGenerationTimeoutMs, remainingStageMs))
      });
      const subject = settings.subjects.find((entry) => entry.id === result.metadata.subject);
      if (!subjectBuckets.has(result.metadata.subject)) {
        subjectBuckets.set(result.metadata.subject, {
          subject,
          lectures: [],
          weekPageUrl: null
        });
      }
      const bucket = subjectBuckets.get(result.metadata.subject);
      bucket.lectures.push(result);

      if (!dryRun) {
        const markdownContent = await fs.readFile(outputPath, "utf8");
        const upload = await withTimeout(uploadNoteHierarchy({
          subjectName: subject.name,
          weekNo,
          lectureNo: result.metadata.lecture,
          markdownContent,
          lectureTitle: result.lectureTopic,
          charCount: result.characterCount,
          timeoutMs: notionUploadTimeoutMs
        }), notionUploadTimeoutMs + 1000, `Notion upload timed out after ${notionUploadTimeoutMs}ms`);
        bucket.weekPageUrl = upload.weekPage.url;
        uploadResults.push({
          ok: true,
          subject_id: result.metadata.subject,
          subject_name: subject.name,
          lecture_no: result.metadata.lecture,
          lecture_title: upload.lectureInfo.lectureTitle,
          char_count: upload.lectureInfo.charCount,
          note_path: outputPath,
          subject_page_id: upload.subjectPage.id,
          week_page_id: upload.weekPage.id,
          week_page_url: upload.weekPage.url,
          lecture_page_id: upload.lecturePage.id,
          lecture_page_url: upload.lectureInfo.lecturePageUrl,
          block_count: upload.lecturePage.blockCount
        });
        bucket.lectures[bucket.lectures.length - 1] = {
          ...result,
          lecturePageUrl: upload.lectureInfo.lecturePageUrl,
          lectureTitle: upload.lectureInfo.lectureTitle,
          characterCount: upload.lectureInfo.charCount
        };
      } else {
        bucket.weekPageUrl = notionPageUrl(settings.notion?.notes_root_page_id);
      }

      successCount += 1;
    } catch (error) {
      failures.push({ transcriptPath, error: error.message });
      uploadResults.push({
        ok: false,
        transcript_path: transcriptPath,
        error: error.message
      });
    }
  }

  await writeNotionUploadLog(weekNo, uploadResults);

  for (const bucket of subjectBuckets.values()) {
    bucket.lectures.sort((left, right) => left.metadata.lecture - right.metadata.lecture);
    const lines = [
      `📖 [${bucket.subject.name}] ${weekNo}주차 강의노트 생성 완료`
    ];
    for (const lecture of bucket.lectures) {
      lines.push(`- ${lecture.metadata.lecture}강: ${lecture.lectureTitle || lecture.lectureTopic} (${lecture.characterCount.toLocaleString("en-US")}자)`);
      if (lecture.lecturePageUrl) {
        lines.push(`  🔗 ${lecture.lecturePageUrl}`);
      }
    }
    await telegram.send(lines.join("\n"), { dryRun });
  }

  const allNotesUrl = notionPageUrl(settings.notion?.notes_root_page_id);
  await telegram.send(`📚 ${weekNo}주차 전 과목 강의노트 Notion 업로드 완료 (${successCount}개)\n🔗 ${allNotesUrl}`, { dryRun });

  return {
    ok: failures.length === 0,
    successCount,
    failureCount: failures.length,
    failures,
    notesUrl: allNotesUrl,
    uploadResults,
    stageTimedOut: Date.now() > stageDeadlineAt,
    timeouts: {
      stageTimeoutMs,
      noteGenerationTimeoutMs,
      notionUploadTimeoutMs
    },
    bySubject: [...subjectBuckets.values()].map((bucket) => ({
      subjectId: bucket.subject.id,
      subjectName: bucket.subject.name,
      lectureCount: bucket.lectures.length,
      weekPageUrl: bucket.weekPageUrl,
      lecturePages: bucket.lectures.map((lecture) => ({
        lectureNo: lecture.metadata.lecture,
        lectureTitle: lecture.lectureTitle || lecture.lectureTopic,
        charCount: lecture.characterCount,
        lecturePageUrl: lecture.lecturePageUrl || bucket.weekPageUrl
      }))
    }))
  };
}

async function sendDryRunPlaybackMessages(weekNo) {
  for (const subject of settings.subjects || []) {
    await telegram.send([
      `✅ [${subject.name}] ${weekNo}주차 수강 완료`,
      "재생: 3 | 스킵: 0 | 실패: 0 (시뮬레이션)",
      "소요: 45분 12초 (시뮬레이션)",
      "⚙️ 실제 실행 시 정확한 수치로 대체됩니다"
    ].join("\n"), { dryRun: true });
  }

  await telegram.send([
    `🎉 ${weekNo}주차 전 과목 수강 완료!`,
    `총 재생: ${expectedLectureCount} | 스킵: 0 | 실패: 0 (시뮬레이션 예상값)`,
    "총 소요: 6시간 00분 (시뮬레이션)",
    "⚙️ 실제 실행 시 정확한 수치로 대체됩니다"
  ].join("\n"), { dryRun: true });
}

async function verifyPlayback(weekNo) {
  const currentState = await state.load();
  const unique = new Map();
  for (const entry of currentState.completed || []) {
    if (Number(entry.week) !== Number(weekNo)) {
      continue;
    }
    unique.set(`${entry.subject_id}:${entry.lecture_no}`, entry);
  }
  return {
    count: unique.size,
    details: [...unique.values()]
  };
}

async function verifyAudio(weekNo) {
  const files = await collectLectureFiles(audioRoot, weekNo, ".mp3");
  let validCount = 0;
  for (const filePath of files) {
    try {
      const { stdout } = await execFileAsync("ffprobe", [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        filePath
      ]);
      if (Number(stdout.trim()) > 0) {
        validCount += 1;
      }
    } catch (error) {
    }
  }
  return {
    count: files.length,
    validCount
  };
}

async function verifyTranscripts(weekNo) {
  const files = await collectLectureFiles(transcriptRoot, weekNo, ".json");
  let validCount = 0;
  for (const filePath of files) {
    try {
      const payload = JSON.parse(await fs.readFile(filePath, "utf8"));
      const fullText = payload.full_text || (payload.segments || []).map((segment) => segment.text).join(" ").trim();
      if (fullText) {
        validCount += 1;
      }
    } catch (error) {
    }
  }
  return {
    count: files.length,
    validCount
  };
}

async function verifyNotes(weekNo) {
  const files = await collectLectureFiles(notesRoot, weekNo, ".md");
  let validCount = 0;
  for (const filePath of files) {
    const markdown = await fs.readFile(filePath, "utf8").catch(() => null);
    if (!markdown) {
      continue;
    }
    if (validateMarkdown(markdown).ok) {
      validCount += 1;
    }
  }
  return {
    count: files.length,
    validCount
  };
}

function buildChecklistLabel(valid, expected, extras = null) {
  const base = typeof expected === "number" ? `${valid}/${expected}` : String(expected);
  return extras ? `${base} ${extras}` : base;
}

function buildLectureKey(subjectId, lectureNo) {
  return `${subjectId || "unknown"}:${Number(lectureNo || 0)}`;
}

function withTimeout(promise, timeoutMs, message) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
}

function formatLectureFailureLabel(failure) {
  if (Number.isFinite(Number(failure?.lecture_no)) && Number(failure.lecture_no) > 0) {
    return `[${failure.subject_name}] ${failure.lecture_no}강`;
  }
  return `[${failure.subject_name || failure.stage || "stage"}]`;
}

function summarizeFailures(failures, formatter = formatLectureFailureLabel, limit = 3) {
  if (!Array.isArray(failures) || failures.length === 0) {
    return null;
  }
  const labels = failures.slice(0, limit).map((failure) => formatter(failure));
  const suffix = failures.length > limit ? ` 외 ${failures.length - limit}건` : "";
  return `${labels.join(", ")}${suffix}`;
}

function filterResolvedPlaybackFailures(playbackFailures, playbackVerified) {
  const completedKeys = new Set((playbackVerified?.details || []).map((entry) => buildLectureKey(entry.subject_id, entry.lecture_no)));
  return (playbackFailures || []).filter((failure) => {
    if (!failure?.subject_id || !failure?.lecture_no) {
      return true;
    }
    return !completedKeys.has(buildLectureKey(failure.subject_id, failure.lecture_no));
  });
}

function buildNoteFailures(noteResult) {
  const subjectNameById = new Map((settings.subjects || []).map((subject) => [subject.id, subject.name]));
  const failures = [];

  for (const failure of noteResult?.failures || []) {
    const transcriptPath = String(failure?.transcriptPath || failure?.transcript_path || "");
    const match = parseTranscriptIdentity(transcriptPath);
    if (match.subjectId && match.lectureNo) {
      failures.push({
        subject_id: match.subjectId,
        subject_name: subjectNameById.get(match.subjectId) || match.subjectId,
        lecture_no: Number(match.lectureNo),
        error: failure.error || "노트 생성 실패",
        transcript_path: transcriptPath
      });
      continue;
    }

    failures.push({
      subject_name: "notes",
      lecture_no: null,
      error: failure.error || "노트 생성 실패",
      transcript_path: transcriptPath || null
    });
  }

  if (!failures.length && noteResult?.ok === false && noteResult?.error) {
    failures.push({
      subject_name: "notes",
      lecture_no: null,
      error: noteResult.error
    });
  }

  return failures;
}

function buildNoticeFailures(noticeResult) {
  if (noticeResult?.ok === false) {
    return [{
      subject_name: "notices",
      lecture_no: null,
      error: noticeResult.error || "공지 수집 실패"
    }];
  }
  return [];
}

function buildCleanupFailures(cleanupResult) {
  if (cleanupResult?.ok === false) {
    return [{
      subject_name: "cleanup",
      lecture_no: null,
      error: cleanupResult.error || "파일 정리 실패"
    }];
  }
  return [];
}

function formatMaterialFailureLabel(failure) {
  if (failure?.material_title) {
    return `[${failure.subject_name || "materials"}] ${failure.material_title}`;
  }
  return `[${failure?.subject_name || "materials"}]`;
}

function buildMaterialFailures(materialResult) {
  if (materialResult?.ok === false) {
    return [{
      subject_name: "materials",
      material_title: null,
      error: materialResult.error || "강의자료 수집 실패"
    }];
  }

  const failures = [];
  for (const material of materialResult?.collected || []) {
    for (const file of material.files || []) {
      if (file.download?.status === "failed") {
        failures.push({
          subject_name: material.subject_name,
          material_title: material.title,
          error: file.download.error || "자료 다운로드 실패"
        });
        continue;
      }
      if (file.extraction?.status === "failed") {
        failures.push({
          subject_name: material.subject_name,
          material_title: material.title,
          error: file.extraction.error || "자료 추출 실패"
        });
        continue;
      }
      if (file.drive?.status === "failed") {
        failures.push({
          subject_name: material.subject_name,
          material_title: material.title,
          error: file.drive.error || "자료 Drive 업로드 실패"
        });
      }
    }
  }
  return failures;
}

function formatStageFailureLabel(failure) {
  if (!failure) {
    return "실패";
  }
  if (failure.subject_name === "notices") {
    return failure.error || "공지 수집 실패";
  }
  if (failure.subject_name === "materials") {
    return failure.error || "강의자료 수집 실패";
  }
  return formatLectureFailureLabel(failure);
}

function buildWeekDetectionSummary(reportData) {
  return `${reportData.week_detection_status || "⚠️ 감지 상태 미상"}: ${reportData.week_detection_detail || "상세 없음"}`;
}

function countByStatus(entries, targetStatus) {
  return (entries || []).filter((entry) => entry.status === targetStatus).length;
}

function deriveNoticeStage(reportData) {
  const stats = reportData.notice_result?.subjectStats || {};
  const checkedCount = Number(stats.checked_count || 0);
  const successCount = Number(stats.success_count || 0);
  const failCount = Number(stats.fail_count || 0);
  const skippedCount = Number(stats.skipped_count || 0);
  const newCount = Number(reportData.notice_result?.newNoticeCount || 0);
  const importantCount = Number(reportData.notice_result?.importantCount || 0);

  let status = "completed";
  if (reportData.notice_result?.ok === false) {
    status = "failed";
  } else if (failCount > 0) {
    status = successCount > 0 ? "partial" : "failed";
  } else if (newCount === 0) {
    status = "no_new_confirmed";
  }

  return {
    status,
    checked_count: checkedCount,
    success_count: successCount,
    fail_count: failCount,
    skipped_count: skippedCount,
    new_count: newCount,
    important_count: importantCount
  };
}

function deriveMaterialsStage(reportData) {
  const stats = reportData.material_result?.subjectStats || {};
  const checkedCount = Number(stats.checked_count || 0);
  const successCount = Number(stats.success_count || 0);
  const failCount = Number(stats.fail_count || 0);
  const skippedCount = Number(stats.skipped_count || 0);
  const newCount = Number(reportData.material_result?.newMaterialCount || 0);

  let status = newCount > 0 ? `new_${newCount}` : "no_new_confirmed";
  if (reportData.material_result?.ok === false) {
    status = "failed";
  } else if (failCount > 0 || reportData.material_failures.length > 0) {
    status = successCount > 0 ? "partial" : "failed";
  }

  return {
    status,
    checked_count: checkedCount,
    success_count: successCount,
    fail_count: failCount,
    skipped_count: skippedCount,
    new_count: newCount,
    indexed_count: Number(reportData.material_result?.indexedCount || 0),
    drive_uploaded_count: Number(reportData.material_result?.driveUploadedCount || 0)
  };
}

function deriveCalendarStage(reportData, noticeStage) {
  const created = countByStatus(reportData.notice_result?.calendarResults, "created");
  const duplicateSkipped = countByStatus(reportData.notice_result?.calendarResults, "duplicate");
  const newCount = Number(reportData.notice_result?.newNoticeCount || 0);

  let status = "not_run";
  if (reportData.notice_result?.calendarWritten === false) {
    status = "not_run";
  } else if (noticeStage.status === "failed" || noticeStage.status === "partial") {
    status = "not_applied";
  } else if (created > 0) {
    status = "created";
  } else if (duplicateSkipped > 0) {
    status = "duplicate_skipped";
  } else {
    status = "not_applied";
  }

  return {
    status,
    created,
    duplicate_skipped: duplicateSkipped,
    not_applied: status === "not_applied" ? 1 : 0,
    not_run: status === "not_run" ? 1 : 0,
    new_count: newCount
  };
}

function deriveStatusLevel(reportData, noticeStage, materialsStage) {
  if (reportData.fatal_error || reportData.status === "failed") {
    return "failed";
  }

  const hasPartialSignals = Boolean(
    reportData.lecture_failures.length
    || reportData.download_failures.length
    || reportData.whisper_failures.length
    || reportData.note_failures.length
    || reportData.cleanup_failures.length
    || reportData.playback_verified.count < expectedLectureCount
    || reportData.audio_verified.validCount < expectedLectureCount
    || reportData.transcript_verified.validCount < expectedLectureCount
    || reportData.note_verified.validCount < expectedLectureCount
    || reportData.notion_verified.verified < expectedLectureCount
    || reportData.week_detection_warning
    || noticeStage.status === "partial"
    || noticeStage.status === "failed"
    || materialsStage.status === "partial"
    || materialsStage.status === "failed"
  );

  return hasPartialSignals ? "partial" : "completed";
}

function describeNoticeStage(stage, suffix = "") {
  if (stage.status === "failed") {
    return {
      label: "실패",
      detail: stage.fail_count > 0
        ? `전체 ${stage.checked_count || stage.fail_count}과목 중 실패 ${stage.fail_count}과목`
        : "공지 수집 실패"
    };
  }
  if (stage.status === "partial") {
    return {
      label: "부분 성공",
      detail: `${stage.success_count}/${stage.checked_count} 과목 성공, ${stage.fail_count} 실패, 신규 ${stage.new_count}건${suffix}`
    };
  }
  if (stage.status === "no_new_confirmed") {
    return {
      label: "✓ 확인 완료",
      detail: `정상 확인, 신규 없음${suffix}`
    };
  }
  return {
    label: "✓ 확인 완료",
    detail: `신규 ${stage.new_count}건 (중요 ${stage.important_count}건)${suffix}`
  };
}

function describeMaterialsStage(stage, suffix = "") {
  if (stage.status === "failed") {
    return {
      label: "실패",
      detail: stage.fail_count > 0
        ? `전체 ${stage.checked_count || stage.fail_count}과목 중 실패 ${stage.fail_count}과목`
        : "강의자료 수집 실패"
    };
  }
  if (stage.status === "partial") {
    return {
      label: "부분 성공",
      detail: `${stage.success_count}/${stage.checked_count} 과목 성공, ${stage.fail_count} 실패, 신규 ${stage.new_count}건${suffix}`
    };
  }
  if (stage.status === "no_new_confirmed") {
    return {
      label: "✓ 확인 완료",
      detail: `정상 확인, 신규 없음${suffix}`
    };
  }
  return {
    label: "✓ 확인 완료",
    detail: `신규 ${stage.new_count}건${suffix}`
  };
}

function describeCalendarStage(stage, suffix = "") {
  if (stage.status === "not_run") {
    return {
      label: "미실행",
      detail: `캘린더 연동 미실행${suffix}`
    };
  }
  if (stage.status === "not_applied") {
    return {
      label: "미반영",
      detail: `적용 대상 없음 또는 공지 단계 이슈${suffix}`
    };
  }
  if (stage.status === "duplicate_skipped") {
    return {
      label: "중복 스킵",
      detail: `중복 스킵 ${stage.duplicate_skipped}건, 신규 0건${suffix}`
    };
  }
  return {
    label: "완료",
    detail: `신규 ${stage.created}건 등록${stage.duplicate_skipped ? `, 중복 스킵 ${stage.duplicate_skipped}건` : ""}${suffix}`
  };
}

function applyReportStatusModel(reportData) {
  const notices = deriveNoticeStage(reportData);
  const materials = deriveMaterialsStage(reportData);
  const calendar = deriveCalendarStage(reportData, notices);
  const statusLevel = deriveStatusLevel(reportData, notices, materials);

  reportData.stages = {
    notices,
    materials,
    calendar
  };
  reportData.status_level = statusLevel;
  reportData.status = statusLevel;
  reportData.status_label = statusLevel === "completed"
    ? "완료"
    : statusLevel === "partial"
      ? "부분 성공"
      : "실패";
  reportData.partialFailure = statusLevel !== "completed";

  const noticeDescription = describeNoticeStage(notices);
  const calendarDescription = describeCalendarStage(calendar);
  const materialDescription = describeMaterialsStage(materials);
  reportData.notice_label = noticeDescription.label;
  reportData.calendar_label = calendarDescription.label;
  reportData.material_label = materialDescription.label;

  return reportData;
}

function buildFinalTelegramMessage(reportData, dryRun) {
  if (reportData.status === "failed") {
    const lines = [
      "═══════════════════════",
      `❌ ${reportData.weekNo}주차 스케줄러 실행 실패`,
      "═══════════════════════",
      `실패 단계: ${reportData.fatal_stage || "unknown"}`,
      `오류: ${reportData.fatal_error || reportData.last_error || "알 수 없음"}`,
      `주차 감지: ${buildWeekDetectionSummary(reportData)}`,
      `인증 정책: ${reportData.authentication_policy}`
    ];
    if (reportData.report_url) {
      lines.push(`📊 리포트: ${dryRun ? formatDryRunUrl(reportData.report_url) : reportData.report_url}`);
    }
    lines.push("═══════════════════════");
    return lines.join("\n");
  }

  const noticeStage = reportData.stages?.notices || deriveNoticeStage(reportData);
  const materialStage = reportData.stages?.materials || deriveMaterialsStage(reportData);
  const calendarStage = reportData.stages?.calendar || deriveCalendarStage(reportData, noticeStage);
  const noticeDescription = describeNoticeStage(noticeStage, simulationSuffix(dryRun));
  const materialDescription = describeMaterialsStage(materialStage, simulationSuffix(dryRun));
  const calendarDescription = describeCalendarStage(calendarStage, simulationSuffix(dryRun));
  const laneTiming = getLaneTimingStats(reportData);
  const laneTimingLine = `⏱️ 실행 시간: 전체 ${formatDuration(laneTiming.totalMs)} (재생 ${formatDuration(laneTiming.playbackMs)} / 작업 ${formatDuration(laneTiming.workerMs)} / 겹침 ${formatDuration(laneTiming.overlapMs)})`;

  if (reportData.status_level === "partial") {
    const lines = [
      "═══════════════════════",
      `⚠️ ${reportData.weekNo}주차 스케줄러 실행 부분 성공`,
      "═══════════════════════",
      `✅ 로그인: ${reportData.login_label}`,
      `ℹ️ 주차 감지: ${buildWeekDetectionSummary(reportData)}`,
      `${reportData.lecture_failures.length ? "⚠️" : "✅"} 강의 재생: ${reportData.playback_verified.count}/${expectedLectureCount}${simulationSuffix(dryRun)}${reportData.lecture_failures.length ? ` (실패 ${reportData.lecture_failures.length}개)` : ""}`
    ];
    for (const failure of reportData.lecture_failures.slice(0, 5)) {
      lines.push(`  - ${formatLectureFailureLabel(failure)}`);
    }
    lines.push(`✅ MP3 다운로드: ${reportData.audio_verified.validCount}/${expectedLectureCount}${simulationSuffix(dryRun)}`);
    lines.push(`✅ Whisper 전사: ${reportData.transcript_verified.validCount}/${expectedLectureCount}${simulationSuffix(dryRun)}`);
    lines.push(`${reportData.note_failures.length ? "⚠️" : "✅"} 학습 노트: ${reportData.note_verified.validCount}/${expectedLectureCount}${simulationSuffix(dryRun)}${reportData.note_failures.length ? ` (실패: ${summarizeFailures(reportData.note_failures)})` : ""}`);
    lines.push(`✅ Notion 업로드: ${reportData.notion_count}/${expectedLectureCount}${simulationSuffix(dryRun)}`);
    lines.push(`${noticeStage.status === "partial" || noticeStage.status === "failed" ? "⚠️" : "✅"} 공지 수집: ${noticeDescription.label} (${noticeDescription.detail})`);
    lines.push(`${calendarStage.status === "created" ? "✅" : calendarStage.status === "duplicate_skipped" ? "ℹ️" : "⚠️"} 캘린더: ${calendarDescription.detail}`);
    lines.push(`${materialStage.status === "partial" || materialStage.status === "failed" ? "⚠️" : "✅"} 강의자료: ${materialDescription.label} (${materialDescription.detail})`);
    lines.push(`${reportData.cleanup_failures.length ? "⚠️" : "✅"} 파일 정리: ${reportData.cleanup_result.summary || "미실행"}${reportData.cleanup_failures.length ? ` (${summarizeFailures(reportData.cleanup_failures, formatStageFailureLabel, 1)})` : ""}`);
    lines.push(laneTimingLine);
    lines.push("");
    if (reportData.week_detection_warning) {
      lines.push(`⚠️ ${reportData.week_detection_warning}`);
    }
    if (reportData.lecture_failures.length) {
      lines.push("⚠️ 실패한 강의는 다음 실행 시 자동 재시도됩니다.");
    }
    lines.push(`📊 리포트: ${dryRun ? formatDryRunUrl(reportData.report_url) : reportData.report_url}`);
    lines.push("═══════════════════════");
    return lines.join("\n");
  }

  return [
    "═══════════════════════",
    `📊 ${reportData.weekNo}주차 스케줄러 실행 완료`,
    "═══════════════════════",
    `✅ 로그인: ${reportData.login_label}`,
    `ℹ️ 주차 감지: ${buildWeekDetectionSummary(reportData)}`,
    `✅ 강의 재생: ${reportData.playback_verified.count}/${expectedLectureCount}${simulationSuffix(dryRun)}`,
    `✅ MP3 다운로드: ${reportData.audio_verified.validCount}/${expectedLectureCount}${simulationSuffix(dryRun)}`,
    `✅ Whisper 전사: ${reportData.transcript_verified.validCount}/${expectedLectureCount}${simulationSuffix(dryRun)}`,
    `✅ 학습 노트: ${reportData.note_verified.validCount}/${expectedLectureCount}${simulationSuffix(dryRun)}`,
    `✅ Notion 업로드: ${reportData.notion_count}/${expectedLectureCount}${simulationSuffix(dryRun)}`,
    `✅ 공지 수집: ${noticeDescription.detail}`,
    `✅ 캘린더: ${calendarDescription.detail}`,
    `✅ 강의자료: ${materialDescription.detail}`,
    `✅ 파일 정리: ${reportData.cleanup_result.summary || "미실행"}`,
    laneTimingLine,
    "",
    `📊 리포트: ${dryRun ? formatDryRunUrl(reportData.report_url) : reportData.report_url}`,
    `📚 학습노트: ${dryRun ? formatDryRunUrl(reportData.notes_url) : reportData.notes_url}`,
    `📢 공지사항: ${dryRun ? formatDryRunUrl(reportData.notice_url) : reportData.notice_url}`,
    `📚 강의자료: ${dryRun ? formatDryRunUrl(reportData.materials_url) : reportData.materials_url}`,
    "",
    `다음 실행: ${reportData.next_run_label}`,
    "═══════════════════════"
  ].join("\n");
}

function buildWeeklyReportMarkdown(reportData) {
  const suffix = simulationSuffix(reportData.dryRun);
  const noticeStage = reportData.stages?.notices || deriveNoticeStage(reportData);
  const materialStage = reportData.stages?.materials || deriveMaterialsStage(reportData);
  const calendarStage = reportData.stages?.calendar || deriveCalendarStage(reportData, noticeStage);
  const noticeDescription = describeNoticeStage(noticeStage, suffix);
  const materialDescription = describeMaterialsStage(materialStage, suffix);
  const calendarDescription = describeCalendarStage(calendarStage, suffix);
  const laneTiming = getLaneTimingStats(reportData);
  const statusRows = [
    ["항목", "상태", "상세"],
    ["로그인", reportData.status === "failed" ? "❌ 실패" : "✅ 성공", reportData.login_label],
    ["주차 감지", reportData.week_detection_warning ? "⚠️ fallback" : reportData.week_detection_status, reportData.week_detection_detail],
    ["강의 재생", reportData.lecture_failures.length === 0 && reportData.playback_verified.count === expectedLectureCount ? "✅ 완료" : "⚠️ 일부 실패", `${reportData.playback_verified.count}/${expectedLectureCount}${suffix} (재생 ${reportData.playback_result.totalPlayedCount}, 스킵 ${reportData.playback_result.totalSkippedCount}, 실패 ${reportData.lecture_failures.length})`],
    ["MP3 다운로드", reportData.audio_verified.validCount === expectedLectureCount ? "✅ 완료" : "⚠️ 일부 실패", `${reportData.audio_verified.validCount}/${expectedLectureCount}${suffix}`],
    ["Whisper 전사", reportData.transcript_verified.validCount === expectedLectureCount ? "✅ 완료" : "⚠️ 일부 실패", `${reportData.transcript_verified.validCount}/${expectedLectureCount}${suffix} (${settings.whisper.model}, ${settings.whisper.device.toUpperCase()})`],
    ["학습 노트", reportData.note_failures.length === 0 && reportData.note_verified.validCount === expectedLectureCount ? "✅ 완료" : "⚠️ 일부 실패", `${reportData.note_verified.validCount}/${expectedLectureCount}${suffix}`],
    ["Notion 업로드", reportData.notion_count === expectedLectureCount ? "✅ 완료" : "⚠️ 일부 실패", `${reportData.notion_count}/${expectedLectureCount}${suffix}`],
    ["공지 수집", noticeStage.status === "partial" ? "⚠️ 부분 성공" : noticeStage.status === "failed" ? "❌ 실패" : "✅ 완료", noticeDescription.detail],
    ["캘린더 등록", calendarStage.status === "created" ? "✅ 완료" : calendarStage.status === "duplicate_skipped" ? "ℹ️ 중복 스킵" : calendarStage.status === "not_run" ? "⏭️ 미실행" : "⚠️ 미반영", calendarDescription.detail],
    ["강의자료", materialStage.status === "partial" ? "⚠️ 부분 성공" : materialStage.status === "failed" ? "❌ 실패" : "✅ 완료", materialDescription.detail],
    ["파일 정리", reportData.cleanup_failures.length ? "⚠️ 일부 실패" : "✅ 완료", reportData.cleanup_result.summary || "미실행"]
  ];

  const table = statusRows.map((row, index) => `| ${row.join(" | ")} |${index === 0 ? "\n|------|------|------|" : ""}`).join("\n");
  const importantLines = reportData.notice_summary.items.length
    ? reportData.notice_summary.items.map((item) => `- 🔴 [${item.subject_name}] ${item.title}`)
    : ["- 중요 공지 없음"];
  const materialLines = reportData.material_summary.items.length
    ? reportData.material_summary.items.slice(0, 5).map((item) => `- 📚 [${item.subject_name}] ${item.title}`)
    : ["- 신규 강의자료 없음"];
  const failureLines = [
    ...(reportData.fatal_error
      ? [`- 치명 실패 (${reportData.fatal_stage || "unknown"}): ${reportData.fatal_error}`]
      : []),
    ...(reportData.week_detection_warning
      ? [`- 주차 감지 경고: ${reportData.week_detection_warning}`]
      : []),
    ...(reportData.lecture_failures.length
      ? ["- 강의 재생 실패", ...reportData.lecture_failures.map((failure) => `  - ${formatLectureFailureLabel(failure)} ${failure.error || "실패"}`)]
      : []),
    ...(reportData.note_failures.length
      ? ["- 학습 노트 실패", ...reportData.note_failures.map((failure) => `  - ${formatLectureFailureLabel(failure)} ${failure.error || "실패"}`)]
      : []),
    ...(reportData.notice_failures.length
      ? ["- 공지 수집 실패", ...reportData.notice_failures.map((failure) => `  - ${failure.error || "실패"}`)]
      : []),
    ...(reportData.material_failures.length
      ? ["- 강의자료 실패", ...reportData.material_failures.map((failure) => `  - ${formatMaterialFailureLabel(failure)} ${failure.error || "실패"}`)]
      : []),
    ...(reportData.download_failures.length
      ? ["- MP3 다운로드 실패", ...reportData.download_failures.map((failure) => `  - ${failure.error || "실패"}`)]
      : []),
    ...(reportData.whisper_failures.length
      ? ["- Whisper 전사 실패", ...reportData.whisper_failures.map((failure) => `  - ${failure.error || "실패"}`)]
      : []),
    ...(reportData.cleanup_failures.length
      ? ["- 파일 정리 실패", ...reportData.cleanup_failures.map((failure) => `  - ${failure.error || "실패"}`)]
      : [])
  ];
  const renderedFailureLines = failureLines.length ? failureLines : ["- 기타 오류 없음"];

  return [
    "# 📊 스케줄러 실행 리포트",
    "",
    `## ${reportData.weekNo}주차 (${reportData.reportDate})`,
    `실행 시작: ${reportData.startedAtLabel}`,
    `실행 종료: ${reportData.endedAtLabel}`,
    `총 소요: ${formatDuration(reportData.elapsedMs)}`,
    `인증 정책: ${reportData.authentication_policy}`,
    "",
    "### 체크리스트",
    table,
    "",
    "### 병렬 실행 통계",
    `- 전체 소요: ${laneTiming.totalMs}ms (${formatDuration(laneTiming.totalMs)})`,
    `- Playback 레인: ${laneTiming.playbackMs}ms (${formatDuration(laneTiming.playbackMs)})`,
    `- Worker 레인: ${laneTiming.workerMs}ms (${formatDuration(laneTiming.workerMs)})`,
    `- 병렬 겹침: ${laneTiming.overlapMs}ms`,
    "- Worker 작업 순서: download → whisper → notes → notices → materials",
    "- 인증 방식: playback: 직접 로그인, worker: auth_coordinator 대기",
    "",
    "### 오류 및 복구",
    ...renderedFailureLines,
    "",
    "### 중요 공지 요약",
    ...importantLines,
    "",
    "### 신규 강의자료 요약",
    ...materialLines
  ].join("\n");
}

async function writeWeeklyReportFiles(reportData, markdown) {
  await fs.mkdir(reportsDir, { recursive: true });
  const markdownPath = path.join(reportsDir, `week${String(reportData.weekNo).padStart(2, "0")}_report.md`);
  const jsonPath = path.join(reportsDir, `week${String(reportData.weekNo).padStart(2, "0")}_report.json`);
  await fs.writeFile(markdownPath, `${markdown}\n`, "utf8");
  await fs.writeFile(jsonPath, `${JSON.stringify(reportData, null, 2)}\n`, "utf8");
  await fs.writeFile(latestWeeklyReportPath, `${JSON.stringify(reportData, null, 2)}\n`, "utf8");
  const reportFiles = (await fs.readdir(reportsDir).catch(() => []))
    .filter((entry) => /^week\d+_report\.md$/.test(entry))
    .sort((left, right) => right.localeCompare(left));
  const markdownParts = [];
  for (const fileName of reportFiles) {
    markdownParts.push((await fs.readFile(path.join(reportsDir, fileName), "utf8")).trim());
  }
  return {
    markdownPath,
    jsonPath,
    cumulativeMarkdown: markdownParts.filter(Boolean).join("\n\n---\n\n")
  };
}

async function finalizeOrchestratorFailure({
  dryRun,
  startedAt,
  weekDecision,
  weekNo,
  reportDate,
  fatalStage,
  error
}) {
  const endedAt = new Date();
  const reportData = await createBaseReportData({
    weekNo,
    reportDate,
    startedAt,
    endedAt,
    dryRun,
    weekDecision
  });
  const fatalMessage = error?.message || "알 수 없는 오류";

  reportData.status = "failed";
  reportData.status_level = "failed";
  reportData.status_label = "실패";
  reportData.partialFailure = true;
  reportData.fatal_stage = fatalStage || "unknown";
  reportData.fatal_error = fatalMessage;
  reportData.login_label = reportData.fatal_stage === "login"
    ? `실패 (${fatalMessage})`
    : "미실행";
  reportData.notice_summary = await readJsonOrFallback(latestNoticeSummaryPath, { items: [] });
  reportData.material_summary = await readJsonOrFallback(latestMaterialsSummaryPath, { items: [] });
  reportData.stage_failures = [{
    stage: reportData.fatal_stage,
    subject_name: reportData.fatal_stage,
    error: fatalMessage
  }];
  reportData.failures = [...reportData.stage_failures];
  applyReportStatusModel(reportData);

  await updateState({
    current_stage: "failed",
    status: "failed",
    last_error: `${reportData.fatal_stage}: ${fatalMessage}`
  }, dryRun);

  const reportMarkdown = buildWeeklyReportMarkdown(reportData);
  await writeWeeklyReportFiles(reportData, reportMarkdown);

  try {
    await telegram.send(buildFinalTelegramMessage(reportData, dryRun), { dryRun });
  } catch (telegramError) {
    await logStage("final", "telegram_failed", {
      weekNo: reportData.weekNo,
      error: telegramError.message
    }).catch(() => {});
  }

  return reportData;
}

function toLocalLabel(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: settings.schedule?.timezone || "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date).replace(",", "");
}

async function incrementWeek(weekNo, dryRun) {
  if (dryRun) {
    return;
  }
  const nextWeek = weekNo + 1;
  const totalWeeks = Number(settings.course.total_weeks || 0);
  const persistedWeek = nextWeek > totalWeeks ? totalWeeks : nextWeek;
  await state.update({
    status: "idle",
    current_week: persistedWeek,
    current_subject: null,
    current_lecture: null,
    current_stage: null,
    last_error: null,
    lanes: null
  });
  if (weekNo >= totalWeeks) {
    await telegram.send([
      "🎓 전체 학기 수강 완료!",
      "═══════════════════════",
      `총 ${totalWeeks}주차 전 과목 수강이 모두 완료되었습니다.`,
      "",
      "다음 학기 시작 시:",
      "1. config/settings.json에서 subjects 배열 업데이트",
      "2. 필요하면 config/settings.json의 current_week 기본값 검토",
      "3. data/state.json 초기화",
      "═══════════════════════"
    ].join("\n"));
  }
}

async function runOrchestrator(options = {}) {
  const dryRun = options.dryRun === true;
  const allowAutoLogin = shouldAllowSchedulerAutoLogin(options);
  const startedAt = new Date();
  const reportDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: settings.schedule?.timezone || "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(startedAt);
  let weekDecision = {
    weekNo: await resolveWeekNo(options.weekNo),
    source: dryRun ? "dry-run-fallback" : "unknown",
    error: null
  };
  let weekNo = Number(weekDecision.weekNo);
  let fatalStage = "week-detection";

  try {
    weekDecision = await determineCurrentWeek({
      explicitWeekNo: options.weekNo,
      dryRun,
      allowAutoLogin
    });
    weekNo = Number(weekDecision.weekNo);

    await logStage("start", "entered", { weekNo, dryRun, week_source: weekDecision.source });
    await updateState({ status: dryRun ? "dry-run" : "running", current_week: weekNo, current_stage: "start" }, dryRun);

    fatalStage = "login";
    await logStage("login", "entered", { weekNo });
    await updateState({ current_stage: "login" }, dryRun);
    const loginResult = await verifyLoginStage(dryRun, { allowAutoLogin });
    await logStage("login", "completed", loginResult);

    await logStage("detect", "entered", { weekNo, skipped: dryRun });
    try {
      const detectResult = await runPortalDetectionStage({ dryRun, allowAutoLogin, weekNo });
      await logStage("detect", "completed", {
        skipped: detectResult.skipped === true,
        active_profile_id: detectResult.activeProfileId || null,
        drift_count: detectResult.drift?.drifts?.length || 0,
        auto_updated_fields: detectResult.autoUpdatedFields || []
      });
    } catch (error) {
      await logStage("detect", "warning", { error: error.message, weekNo });
      console.warn(`Portal detection skipped: ${error.message}`);
    }

    await telegram.send(`${weekNo}주차 강의 수강을 시작합니다`, { dryRun });

    fatalStage = "parallel-lanes";
    await logStage("parallel-lanes", "entered", { weekNo });
    await updateState({
      current_stage: "parallel-lanes",
      lanes: {
        playback: { status: "pending" },
        worker: { status: "pending" }
      }
    }, dryRun);
    const laneResult = await laneScheduler.run({
      weekNo,
      dryRun,
      allowAutoLogin,
      sendTelegram: true,
      expectedLectureCount,
      runPlaybackFn: runPlayback,
      runDownloadFn: (opts) => runDownloadBatch(opts),
      runWhisperFn: (opts) => runWhisperStage(opts.weekNo, dryRun),
      runNotesFn: (opts) => generateAndUploadNotes(opts.weekNo, {
        dryRun,
        stageTimeoutMs: settings.llm?.notes_stage_timeout_ms || 1800000,
        noteGenerationTimeoutMs: settings.llm?.note_generation_timeout_ms || 180000,
        notionUploadTimeoutMs: settings.notion?.note_upload_timeout_ms || 120000
      }),
      runNoticesFn: (opts) => runNoticeCollection(opts),
      runMaterialsFn: (opts) => runMaterialCollection(opts),
      logStageFn: logStage,
      updateStateFn: updateState,
      updateLaneFn: (laneKey, patch) => updateLaneState(laneKey, patch, dryRun)
    });
    if (dryRun) {
      await sendDryRunPlaybackMessages(weekNo);
    }
    await logStage("parallel-lanes", "completed", {
      playback_ok: laneResult.playbackResult.ok !== false,
      worker_download_ok: laneResult.workerResults.download?.ok !== false,
      worker_whisper_ok: laneResult.workerResults.whisper?.ok !== false,
      worker_notes_ok: laneResult.workerResults.notes?.ok !== false,
      worker_notices_ok: laneResult.workerResults.notices?.ok !== false,
      worker_materials_ok: laneResult.workerResults.materials?.ok !== false,
      total_ms: laneResult.laneTimings.total_ms
    });

    const { timing: playbackTiming, ...playbackResult } = laneResult.playbackResult;
    const { timing: workerTiming, ...workerResults } = laneResult.workerResults;
    const downloadResult = workerResults.download || {
      ok: false,
      success_count: 0,
      failure_count: 0,
      results: [],
      failures: []
    };
    const whisperResult = workerResults.whisper || {
      ok: false,
      file_count: 0,
      saved_count: 0,
      summary_path: null
    };
    const noteResult = workerResults.notes || {
      ok: false,
      successCount: 0,
      failureCount: expectedLectureCount,
      failures: [],
      notesUrl: null,
      uploadResults: [],
      bySubject: []
    };
    const noticeResult = workerResults.notices || { ok: false, newNoticeCount: 0 };
    const materialResult = workerResults.materials || { ok: false, newMaterialCount: 0 };

    if (noticeResult.ok !== false) {
      await telegram.send(buildCalendarRegistrationTelegramMessage({
        total: noticeResult.newNoticeCount,
        important: noticeResult.importantCount,
        registeredEntries: noticeResult.calendarSummary || []
      }), { dryRun });
    }

    fatalStage = "verify";
    await logStage("verify", "entered", { weekNo, lane: "post" });
    await updateState({ current_stage: "verify" }, dryRun);
    const playbackVerified = dryRun ? { count: playbackResult.totalPlayedCount } : await verifyPlayback(weekNo);
    const audioVerified = dryRun ? { count: expectedLectureCount, validCount: expectedLectureCount } : await verifyAudio(weekNo);
    const transcriptVerified = dryRun ? { count: expectedLectureCount, validCount: expectedLectureCount } : await verifyTranscripts(weekNo);
    const noteVerified = dryRun ? { count: expectedLectureCount, validCount: expectedLectureCount } : await verifyNotes(weekNo);
    const notionVerified = dryRun
      ? { expected: expectedLectureCount, verified: expectedLectureCount, ok: true }
      : await verifyNotionUpload(weekNo, expectedLectureCount);
    await logStage("verify", "completed", { playbackVerified, audioVerified, transcriptVerified, noteVerified, notionVerified, lane: "post" });

    const cleanupResult = await runOptionalStage({
      stage: "cleanup",
      stageLabel: "파일 정리",
      weekNo,
      dryRun,
      logPayload: { lane: "post" },
      runner: async () => cleanupWeekArtifacts({ weekNo, noteResult, dryRun }),
      fallback: (error) => ({
        summary: `파일 정리 실패: ${error.message}`,
        deleted_audio_count: 0,
        kept_audio_count: 0,
        deleted_temp_dir_count: 0
      })
    });

    const endedAt = new Date();
    const lectureFailures = filterResolvedPlaybackFailures([
      ...(playbackResult.failures || []),
      ...(playbackResult.missingLectures || []).map((missing) => ({
        subject_id: missing.subject_id || missing.subject?.id,
        subject_name: missing.subject_name || missing.subject?.name,
        lecture_no: missing.lecture_no,
        error: missing.error || "Verification failed"
      }))
    ], playbackVerified);
    const noteFailures = buildNoteFailures(noteResult);
    const noticeFailures = buildNoticeFailures(noticeResult);
    const materialFailures = buildMaterialFailures(materialResult);
    const cleanupFailures = buildCleanupFailures(cleanupResult);
    const downloadFailures = downloadResult.ok === false ? [{ error: downloadResult.error }] : [];
    const whisperFailures = whisperResult.ok === false ? [{ error: whisperResult.error }] : [];
    const stageFailures = [
      ...downloadFailures.map((failure) => ({ stage: "download", ...failure })),
      ...whisperFailures.map((failure) => ({ stage: "whisper", ...failure })),
      ...noteFailures.map((failure) => ({ stage: "notes", ...failure })),
      ...noticeFailures.map((failure) => ({ stage: "notices", ...failure })),
      ...materialFailures.map((failure) => ({ stage: "materials", ...failure })),
      ...cleanupFailures.map((failure) => ({ stage: "cleanup", ...failure }))
    ];
    const weekDetection = buildWeekDetectionInfo(weekDecision, dryRun);
    const reportData = {
      weekNo,
      reportDate,
      startedAtLabel: toLocalLabel(startedAt),
      endedAtLabel: toLocalLabel(endedAt),
      elapsedMs: endedAt.getTime() - startedAt.getTime(),
      laneTimings: laneResult.laneTimings,
      login_label: loginResult.label,
      playback_result: playbackResult,
      playback_verified: playbackVerified,
      audio_verified: audioVerified,
      transcript_verified: transcriptVerified,
      note_verified: noteVerified,
      notion_count: notionVerified.verified,
      notion_verified: notionVerified,
      notice_result: noticeResult,
      notice_summary: await readJsonOrFallback(latestNoticeSummaryPath, { items: [] }),
      material_result: materialResult,
      material_summary: await readJsonOrFallback(latestMaterialsSummaryPath, { items: [] }),
      calendar_created_count: (noticeResult.calendarResults || []).filter((entry) => entry.status === "created").length,
      lecture_failures: lectureFailures,
      note_failures: noteFailures,
      notice_failures: noticeFailures,
      material_failures: materialFailures,
      cleanup_result: cleanupResult,
      cleanup_failures: cleanupFailures,
      download_failures: downloadFailures,
      whisper_failures: whisperFailures,
      stage_failures: stageFailures,
      failures: lectureFailures,
      notes_url: noteResult.notesUrl,
      notice_url: noticeResult.noticesPageUrl,
      materials_url: materialResult.materialsPageUrl,
      next_run_label: `${Math.min(weekNo + 1, settings.course.total_weeks)}주차 (${settings.schedule.cron_description})`,
      status: "completed",
      status_level: "completed",
      status_label: "완료",
      playback_label: buildChecklistLabel(playbackVerified.count, expectedLectureCount),
      download_label: buildChecklistLabel(audioVerified.validCount, expectedLectureCount),
      transcript_label: buildChecklistLabel(transcriptVerified.validCount, expectedLectureCount),
      note_label: buildChecklistLabel(noteVerified.validCount, expectedLectureCount),
      notion_label: buildChecklistLabel(notionVerified.verified, expectedLectureCount),
      notice_label: noticeFailures.length ? "실패" : `신규 ${noticeResult.newNoticeCount}건`,
      calendar_label: noticeFailures.length ? "미반영" : `${(noticeResult.calendarResults || []).filter((entry) => entry.status === "created").length}건 등록`,
      cleanup_label: cleanupResult.summary || "미실행",
      dryRun,
      partialFailure: Boolean(
        lectureFailures.length
        || downloadFailures.length
        || whisperFailures.length
        || noteFailures.length
        || noticeFailures.length
        || materialFailures.length
        || cleanupFailures.length
        || playbackVerified.count < expectedLectureCount
        || audioVerified.validCount < expectedLectureCount
        || transcriptVerified.validCount < expectedLectureCount
        || noteVerified.validCount < expectedLectureCount
        || notionVerified.verified < expectedLectureCount
        || weekDetection.warning
      ),
      report_url: null,
      week_detection_source: weekDetection.source,
      week_detection_status: weekDetection.status,
      week_detection_detail: weekDetection.detail,
      week_detection_warning: weekDetection.warning,
      authentication_policy: buildAuthenticationPolicyNote(),
      fatal_stage: null,
      fatal_error: null
    };
    applyReportStatusModel(reportData);

    fatalStage = "report";
    await logStage("report", "entered", { weekNo });
    const reportMarkdown = buildWeeklyReportMarkdown(reportData);
    const reportFiles = await writeWeeklyReportFiles(reportData, reportMarkdown);
    if (!dryRun) {
      const reportUpload = await uploadSchedulerReport(weekNo, reportMarkdown, reportDate);
      reportData.report_url = reportUpload.url;
    } else {
      reportData.report_url = notionPageUrl(settings.notion?.notes_root_page_id);
    }
    await fs.writeFile(reportFiles.jsonPath, `${JSON.stringify(reportData, null, 2)}\n`, "utf8");
    await fs.writeFile(latestWeeklyReportPath, `${JSON.stringify(reportData, null, 2)}\n`, "utf8");
    await logStage("report", "completed", { report_url: reportData.report_url });

    fatalStage = "final";
    await logStage("final", "entered", { weekNo });
    await updateState({
      current_stage: "final",
      status: reportData.status_level,
      last_error: reportData.status_level !== "completed"
        ? summarizeFailures(reportData.stage_failures, formatStageFailureLabel, 1) || summarizeFailures(reportData.lecture_failures, formatStageFailureLabel, 1) || reportData.week_detection_warning || "일부 단계 실패"
        : null
    }, dryRun);
    await telegram.send(buildFinalTelegramMessage(reportData, dryRun), { dryRun });
    await logStage("final", "completed", { weekNo });

    await incrementWeek(weekNo, dryRun);

    return reportData;
  } catch (error) {
    await logStage(fatalStage || "fatal", "failed", {
      weekNo,
      error: error.message
    }).catch(() => {});
    return finalizeOrchestratorFailure({
      dryRun,
      startedAt,
      weekDecision,
      weekNo,
      reportDate,
      fatalStage,
      error
    });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.schedule === "true") {
    console.error(JSON.stringify({
      ok: false,
      error: "Internal cron scheduler is deprecated. Use launchd job com.autolecture.scheduler instead."
    }, null, 2));
    process.exitCode = 64;
    return;
  }

  const result = await runOrchestrator({
    dryRun: args["dry-run"] === "true",
    weekNo: args.week ? Number(args.week) : undefined
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "failed") {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  buildFinalTelegramMessage,
  buildWeeklyReportMarkdown,
  generateAndUploadNotes,
  writeWeeklyReportFiles,
  runOrchestrator
};
