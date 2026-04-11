const fs = require("fs/promises");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { createWriteStream } = require("fs");
const { spawn } = require("child_process");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const stateManager = require(path.join(__dirname, "..", "modules", "state_manager.js"));
const {
  SessionExpiredError,
  clickLectureButton,
  ensureAuthenticatedSession,
  getPlayerFrame,
  openSubjectLectureRoom,
  readLectureEntries,
  saveCookies,
  selectWeek,
  startPlayback,
  waitForPlaybackStart
} = require(path.join(__dirname, "play_lectures.js"));
const {
  readCookiesFile,
  filterValidCookies,
  hasValidSession
} = require(path.join(__dirname, "..", "modules", "cookie_utils.js"));
const { resolveDataFile, resolveSettingsPath } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const cookiesPath = resolveDataFile("cookies.json");
const audioRootDir = resolveSettingsPath(settings.whisper.audio_dir);
const maxRetries = 3;
const syllabusPath = "/atnlcSubj/atnlcApe/list";
const syllabusDownloadPath = "/atnlcSubj/atnlcApe/lectDwnldMP3";
const lmsBaseUrl = settings.site.lms_base_url;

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

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function formatWeek(value) {
  return `w${String(value).padStart(2, "0")}`;
}

function formatDuration(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

async function findFirstVisible(locator) {
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      return candidate;
    }
  }

  return null;
}

function buildOutputPath(subjectId, lectureNo, weekNo) {
  return path.join(audioRootDir, subjectId, formatWeek(weekNo), `lec${lectureNo}.mp3`);
}

function isManifestUrl(url = "") {
  return /\.m3u8(?:[?#]|$)/i.test(url);
}

function isAudioOnlyUrl(url = "", contentType = "") {
  return /\.(mp3|m4a|aac|wav|ogg)(?:[?#]|$)/i.test(url) || /^audio\//i.test(contentType);
}

function isPlayableMediaUrl(url = "", contentType = "") {
  return isAudioOnlyUrl(url, contentType)
    || isManifestUrl(url)
    || /\.(mp4|m4v|mov|webm|ts)(?:[?#]|$)/i.test(url)
    || /(video|mpegurl|mp2t)/i.test(contentType);
}

function dedupeCandidates(entries) {
  const seen = new Set();
  const candidates = [];

  for (const entry of entries) {
    const url = String(entry?.url || "").trim();
    if (!url || seen.has(url)) {
      continue;
    }

    seen.add(url);
    candidates.push({ ...entry, url });
  }

  return candidates;
}

function rankCandidate(candidate) {
  if (candidate.kind === "network" && isAudioOnlyUrl(candidate.url, candidate.content_type)) {
    return 1;
  }
  if (candidate.kind === "frame" && candidate.source === "audio-element") {
    return 2;
  }
  if (isManifestUrl(candidate.url)) {
    return 3;
  }
  if (candidate.kind === "frame") {
    return 4;
  }
  if (isPlayableMediaUrl(candidate.url, candidate.content_type)) {
    return 5;
  }
  return 9;
}

function selectBestCandidate(networkRecords, frameCandidates) {
  const combined = dedupeCandidates([
    ...networkRecords.map((record) => ({
      kind: "network",
      source: "network-response",
      ...record
    })),
    ...frameCandidates.map((record) => ({
      kind: "frame",
      content_type: "",
      status: null,
      ...record
    }))
  ]);

  combined.sort((left, right) => {
    const rankDiff = rankCandidate(left) - rankCandidate(right);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return left.url.localeCompare(right.url);
  });

  return {
    best: combined[0] || null,
    all: combined
  };
}

function createMediaCapture(context) {
  const records = [];

  const onResponse = async (response) => {
    const url = response.url();
    const headers = await response.allHeaders().catch(() => ({}));
    const contentType = String(headers["content-type"] || "").toLowerCase();

    if (!isPlayableMediaUrl(url, contentType)) {
      return;
    }

    records.push({
      captured_at: new Date().toISOString(),
      url,
      status: response.status(),
      content_type: contentType
    });
  };

  context.on("response", onResponse);

  return {
    records,
    stop() {
      context.off("response", onResponse);
    }
  };
}

async function readFrameMediaSources(frame) {
  return frame.evaluate(({ videoSelector, audioSelector }) => {
    const candidates = [];
    const seen = new Set();

    const collect = (element, source) => {
      if (!element) {
        return;
      }

      for (const url of [element.currentSrc, element.src].map((value) => String(value || "").trim()).filter(Boolean)) {
        if (seen.has(url)) {
          continue;
        }

        seen.add(url);
        candidates.push({ source, url });
      }
    };

    collect(document.querySelector(videoSelector), "video-element");
    if (audioSelector) {
      collect(document.querySelector(audioSelector), "audio-element");
    }

    return candidates;
  }, {
    videoSelector: selectors.player.video_element,
    audioSelector: selectors.player.audio_element
  });
}

async function downloadDirectFile(url, outputPath) {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Direct download failed with status ${response.status}`);
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(outputPath));
}

async function extractAudioWithFfmpeg(url, outputPath) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  await new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-y",
      "-i", url,
      "-vn",
      "-acodec", "libmp3lame",
      "-q:a", "2",
      outputPath
    ], {
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      if (error.code === "ENOENT") {
        reject(new Error("ffmpeg is not installed. Install it with `brew install ffmpeg`."));
        return;
      }

      reject(error);
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim() || "unknown error"}`));
    });
  });
}

async function removeIfExists(filePath) {
  await fs.rm(filePath, { force: true }).catch(() => {});
}

async function downloadCandidate(candidate, outputPath) {
  if (isAudioOnlyUrl(candidate.url, candidate.content_type)) {
    await downloadDirectFile(candidate.url, outputPath);
    return "direct-audio";
  }

  await extractAudioWithFfmpeg(candidate.url, outputPath);
  return isManifestUrl(candidate.url) ? "ffmpeg-hls" : "ffmpeg-video";
}

async function downloadWithRetries(candidate, outputPath) {
  let lastError;

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      await removeIfExists(outputPath);
      const method = await downloadCandidate(candidate, outputPath);
      const stats = await fs.stat(outputPath);
      return { method, attempt, bytes: stats.size };
    } catch (error) {
      lastError = error;
      await removeIfExists(outputPath);
      if (attempt < maxRetries) {
        await delay(2000 * attempt);
      }
    }
  }

  throw lastError;
}

async function captureLectureMedia(session, lectureEntry) {
  const capture = createMediaCapture(session.context);

  try {
    await clickLectureButton(session.page, lectureEntry);
    const frame = await getPlayerFrame(session.page);
    await startPlayback(frame).catch(() => {});
    await waitForPlaybackStart(session.page, frame, {
      timeoutMs: 15000
    }).catch(() => {});
    await delay(3000);

    const frameCandidates = await readFrameMediaSources(frame).catch(() => []);
    const selection = selectBestCandidate(capture.records, frameCandidates);

    return {
      bestCandidate: selection.best,
      candidates: selection.all
    };
  } finally {
    capture.stop();
  }
}

async function buildCookieHeader(context) {
  const cookies = await context.cookies(lmsBaseUrl);
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

async function openSubjectSyllabusPage(page, subject) {
  await openSubjectLectureRoom(page, subject);

  const currentUrl = page.url();
  if (currentUrl.includes(syllabusPath)) {
    await page.locator(selectors.syllabus.lecture_table).first().waitFor({
      state: "visible",
      timeout: 30000
    });
    return;
  }

  const visibleMenuLocator = await findFirstVisible(page.locator(".moveAtnlcApe, #subjSubMenu a[href=\"/atnlcSubj/atnlcApe/list\"]"));
  if (!visibleMenuLocator) {
    throw new Error(`Syllabus menu was not visible for ${subject.name}`);
  }

  await Promise.allSettled([
    page.waitForURL((url) => url.toString().includes(syllabusPath), {
      timeout: 30000
    }),
    visibleMenuLocator.click({ force: true })
  ]);

  await page.locator(selectors.syllabus.lecture_table).first().waitFor({
    state: "visible",
    timeout: 30000
  });
  await delay(1000);
}

async function readSyllabusEntries(page) {
  return page.evaluate(({ rowSelector, buttonSelector }) => {
    const rows = Array.from(document.querySelectorAll(rowSelector));
    const entries = [];
    let currentWeekLabel = "";
    let currentTitle = "";

    for (const row of rows) {
      const weekLabelCell = row.classList.contains("weekAll") ? row.querySelector("td") : null;
      const titleCell = row.querySelector("td.tdTit");
      const mp3Button = row.querySelector(buttonSelector);

      if (weekLabelCell) {
        currentWeekLabel = String(weekLabelCell.textContent || "").replace(/\s+/g, " ").trim();
      }
      if (titleCell) {
        currentTitle = String(titleCell.textContent || "").replace(/\s+/g, " ").trim();
      }
      if (!mp3Button) {
        continue;
      }

      entries.push({
        week_no: String(row.getAttribute("data-week-no") || "").trim(),
        lecture_no: Number(row.getAttribute("data-lect-no") || "0"),
        week_label: currentWeekLabel,
        lecture_title: currentTitle,
        cloud_path: String(mp3Button.getAttribute("data-file-path") || "").trim(),
        file_name: String(mp3Button.getAttribute("data-file-nm") || "").trim(),
        media_type: String(mp3Button.getAttribute("data-media-type") || "").trim(),
        button_text: String(mp3Button.textContent || "").replace(/\s+/g, " ").trim(),
        row_text: String(row.textContent || "").replace(/\s+/g, " ").trim()
      });
    }

    return entries;
  }, {
    rowSelector: selectors.syllabus.lecture_row,
    buttonSelector: selectors.syllabus.audio_download_btn
  });
}

function buildSyllabusPayload(subject, entry) {
  const weekLabel = entry.week_label || `${Number(entry.week_no)}주차`;
  const fileLabel = `${subject.name}_${weekLabel}_${entry.lecture_no}강`;
  return new URLSearchParams({
    wkendCd: String(Number(entry.week_no)).padStart(2, "0"),
    lectNo: String(entry.lecture_no),
    cloudPathNm: entry.cloud_path,
    fileNm: fileLabel,
    extnNm: "mp3"
  });
}

async function downloadSyllabusMp3(session, subject, entry, outputPath) {
  const buttonLocator = session.page.locator(`${selectors.syllabus.audio_download_btn}[data-file-path="${entry.cloud_path}"]`).first();
  await buttonLocator.waitFor({
    state: "visible",
    timeout: 15000
  });

  const downloadPromise = session.page.waitForEvent("download", {
    timeout: 15000
  });
  await buttonLocator.click({ force: true });
  const download = await downloadPromise;
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await download.saveAs(outputPath);
  const failure = await download.failure();
  if (failure) {
    throw new Error(`Playwright download failed: ${failure}`);
  }

  const stats = await fs.stat(outputPath);
  if (stats.size === 0) {
    throw new Error("Playwright download created an empty file");
  }

  return {
    method: "playwright-download",
    attempt: 1,
    bytes: stats.size,
    selected_media_url: download.url(),
    selected_media_source: "playwright-download-event",
    suggested_filename: download.suggestedFilename()
  };
}

async function downloadSyllabusRequest(session, subject, entry, outputPath) {
  const cookieHeader = await buildCookieHeader(session.context);
  const response = await fetch(new URL(syllabusDownloadPath, lmsBaseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookieHeader,
      Origin: lmsBaseUrl,
      Referer: new URL(syllabusPath, lmsBaseUrl).toString()
    },
    body: buildSyllabusPayload(subject, entry)
  });

  if (!response.ok || !response.body) {
    throw new Error(`Syllabus download failed with status ${response.status}`);
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(outputPath));
  const stats = await fs.stat(outputPath);
  if (stats.size === 0) {
    throw new Error("Syllabus download created an empty file");
  }

  return {
    method: "syllabus-post",
    attempt: 1,
    bytes: stats.size,
    selected_media_url: new URL(syllabusDownloadPath, lmsBaseUrl).toString(),
    selected_media_source: "syllabus-download-button",
    request_payload: buildSyllabusPayload(subject, entry).toString()
  };
}

async function downloadLectureFallback(session, subject, entry, outputPath) {
  await openSubjectLectureRoom(session.page, subject);
  const weekSelected = await selectWeek(session.page, Number(entry.week_no));
  if (!weekSelected) {
    throw new Error(`Week ${entry.week_no} is not available for ${subject.name}`);
  }

  const lectureEntries = await readLectureEntries(session.page);
  const lectureEntry = lectureEntries.find((candidate) => candidate.lecture_no === entry.lecture_no);
  if (!lectureEntry) {
    throw new Error(`Lecture ${entry.lecture_no} was not found in the lecture room for ${subject.name}`);
  }

  const mediaCapture = await captureLectureMedia(session, lectureEntry);
  if (!mediaCapture.bestCandidate) {
    throw new Error(`No fallback media URL detected for ${subject.name} lecture ${entry.lecture_no}`);
  }

  const downloadResult = await downloadWithRetries(mediaCapture.bestCandidate, outputPath);
  return {
    method: `fallback-${downloadResult.method}`,
    attempt: downloadResult.attempt,
    bytes: downloadResult.bytes,
    selected_media_url: mediaCapture.bestCandidate.url,
    selected_media_source: mediaCapture.bestCandidate.source,
    candidate_count: mediaCapture.candidates.length
  };
}

async function processLecture(session, subject, entry, options = {}) {
  const outputPath = buildOutputPath(subject.id, entry.lecture_no, Number(entry.week_no));
  const existing = await fs.stat(outputPath).catch(() => null);
  const force = options.force === true;

  if (!force && existing && existing.size > 0) {
    return {
      subject_id: subject.id,
      subject_name: subject.name,
      week_no: Number(entry.week_no),
      lecture_no: entry.lecture_no,
      lecture_title: entry.lecture_title,
      output_path: outputPath,
      file_size_bytes: existing.size,
      download_method: "existing-file",
      attempts: 0,
      selected_media_url: null,
      selected_media_source: null,
      candidate_count: 0
    };
  }

  await removeIfExists(outputPath);

  try {
    const primary = await downloadSyllabusMp3(session, subject, entry, outputPath);
    return {
      subject_id: subject.id,
      subject_name: subject.name,
      week_no: Number(entry.week_no),
      lecture_no: entry.lecture_no,
      lecture_title: entry.lecture_title,
      output_path: outputPath,
      file_size_bytes: primary.bytes,
      download_method: primary.method,
      attempts: primary.attempt,
      selected_media_url: primary.selected_media_url,
      selected_media_source: primary.selected_media_source,
      candidate_count: 1,
      request_payload: primary.request_payload
    };
  } catch (primaryError) {
    await removeIfExists(outputPath);
    try {
      const directFallback = await downloadSyllabusRequest(session, subject, entry, outputPath);
      return {
        subject_id: subject.id,
        subject_name: subject.name,
        week_no: Number(entry.week_no),
        lecture_no: entry.lecture_no,
        lecture_title: entry.lecture_title,
        output_path: outputPath,
        file_size_bytes: directFallback.bytes,
        download_method: directFallback.method,
        attempts: directFallback.attempt,
        selected_media_url: directFallback.selected_media_url,
        selected_media_source: directFallback.selected_media_source,
        candidate_count: 1,
        request_payload: directFallback.request_payload,
        fallback_reason: primaryError.message
      };
    } catch (directError) {
      await removeIfExists(outputPath);
    }

    const fallback = await downloadLectureFallback(session, subject, entry, outputPath);
    return {
      subject_id: subject.id,
      subject_name: subject.name,
      week_no: Number(entry.week_no),
      lecture_no: entry.lecture_no,
      lecture_title: entry.lecture_title,
      output_path: outputPath,
      file_size_bytes: fallback.bytes,
      download_method: fallback.method,
      attempts: fallback.attempt,
      selected_media_url: fallback.selected_media_url,
      selected_media_source: fallback.selected_media_source,
      candidate_count: fallback.candidate_count ?? 0,
      fallback_reason: primaryError.message
    };
  }
}

async function runDownloadBatch(options = {}) {
  const force = options.force === true;
  const targetWeekNo = await stateManager.getCurrentWeek(options.weekNo);
  const profileKey = options.profileKey || "playback";
  const owner = options.owner || profileKey;
  const subjectFilter = Array.isArray(options.subjectFilter)
    ? options.subjectFilter
    : null;
  const storedCookies = filterValidCookies(await readCookiesFile(cookiesPath));
  let session;
  const results = [];
  const failures = [];
  const startedAt = Date.now();

  if (owner !== "worker" && !hasValidSession(storedCookies)) {
    return {
      ok: false,
      login_required: true,
      message: "Stored cookies are not valid. Kakao authentication is required before downloading audio."
    };
  }

  try {
    session = await ensureAuthenticatedSession({
      allowAutoLogin: false,
      acceptDownloads: true,
      profileKey,
      owner
    });
  } catch (error) {
    if (error instanceof SessionExpiredError) {
      return {
        ok: false,
        login_required: true,
        message: "Stored cookies are not valid. Kakao authentication is required before downloading audio."
      };
    }

    throw error;
  }

  try {
    const subjects = subjectFilter
      ? settings.subjects.filter((subject) => subjectFilter.includes(subject.id))
      : settings.subjects;

    for (const subject of subjects) {
      await openSubjectSyllabusPage(session.page, subject);
      const syllabusEntries = await readSyllabusEntries(session.page);
      const weekEntries = syllabusEntries.filter((entry) => Number(entry.week_no) === targetWeekNo);

      for (const entry of weekEntries) {
        try {
          if (!session.page.url().includes(syllabusPath)) {
            await openSubjectSyllabusPage(session.page, subject);
          }
          const result = await processLecture(session, subject, entry, { force });
          results.push({ ...result, status: "success" });
        } catch (error) {
          failures.push({
            subject_id: subject.id,
            subject_name: subject.name,
            week_no: Number(entry.week_no),
            lecture_no: entry.lecture_no,
            lecture_title: entry.lecture_title,
            status: "failed",
            error: error.message
          });
        }
      }
    }

    await saveCookies(session.context);
  } finally {
    await session?.context?.close().catch(() => {});
  }

  const elapsedMs = Date.now() - startedAt;
  return {
    ok: failures.length === 0,
    week: targetWeekNo,
    elapsed_ms: elapsedMs,
    elapsed_text: formatDuration(elapsedMs),
    success_count: results.length,
    failure_count: failures.length,
    results,
    failures
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runDownloadBatch({
    force: args.force === "true",
    weekNo: args.week,
    subjectFilter: args.subject
      ? String(args.subject).split(",").map((value) => value.trim()).filter(Boolean)
      : null
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.login_required) {
    process.exitCode = 2;
    return;
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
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
  buildOutputPath,
  buildSyllabusPayload,
  captureLectureMedia,
  createMediaCapture,
  downloadCandidate,
  downloadLectureFallback,
  downloadSyllabusMp3,
  downloadSyllabusRequest,
  downloadWithRetries,
  extractAudioWithFfmpeg,
  openSubjectSyllabusPage,
  readFrameMediaSources,
  runDownloadBatch,
  readSyllabusEntries,
  selectBestCandidate
};
