const fs = require("fs/promises");
const path = require("path");

const settings = require(path.join(__dirname, "config_loader.js"));
const { resolveDataDir, resolveSettingsPath } = require(path.join(__dirname, "profile_manager.js"));

const audioRoot = resolveSettingsPath(settings.whisper.audio_dir);
const tempRoot = resolveDataDir("temp");
const MANAGED_TEMP_SUBDIRS = ["extract_text"];

function weekDir(weekNo) {
  return `w${String(weekNo).padStart(2, "0")}`;
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function createLectureKey(subjectId, lectureNo) {
  return `${subjectId}:${Number(lectureNo)}`;
}

function collectSuccessfulLectureKeys(noteResult) {
  const lectureKeys = new Set();
  for (const entry of noteResult?.uploadResults || []) {
    if (entry?.ok !== false && entry?.subject_id && Number.isFinite(Number(entry?.lecture_no))) {
      lectureKeys.add(createLectureKey(entry.subject_id, entry.lecture_no));
    }
  }
  return lectureKeys;
}

function buildAudioPath(subjectId, weekNo, lectureNo) {
  return path.join(audioRoot, subjectId, weekDir(weekNo), `lec${Number(lectureNo)}.mp3`);
}

async function listWeekAudioFiles(weekNo) {
  const files = [];
  for (const subject of settings.subjects || []) {
    const dirPath = path.join(audioRoot, subject.id, weekDir(weekNo));
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".mp3")) {
        const lectureMatch = entry.name.match(/^lec(\d+)\.mp3$/);
        files.push({
          subject_id: subject.id,
          subject_name: subject.name,
          file_path: path.join(dirPath, entry.name),
          lecture_no: lectureMatch ? Number(lectureMatch[1]) : null,
          file_name: entry.name
        });
      }
    }
  }
  return files;
}

async function cleanupWeekArtifacts(options = {}) {
  const weekNo = Number(options.weekNo);
  const dryRun = options.dryRun === true;
  const successfulLectureKeys = collectSuccessfulLectureKeys(options.noteResult);
  const existingAudioFiles = await listWeekAudioFiles(weekNo);
  const deletedAudio = [];
  const keptAudio = [];
  const missingAudio = [];
  const deletedTempDirectories = [];
  const warnings = [];

  for (const subject of settings.subjects || []) {
    for (let lectureNo = 1; lectureNo <= Number(settings.course?.lectures_per_week || 0); lectureNo += 1) {
      const lectureKey = createLectureKey(subject.id, lectureNo);
      if (!successfulLectureKeys.has(lectureKey)) {
        continue;
      }

      const filePath = buildAudioPath(subject.id, weekNo, lectureNo);
      if (!(await pathExists(filePath))) {
        missingAudio.push({
          subject_id: subject.id,
          subject_name: subject.name,
          lecture_no: lectureNo,
          file_path: filePath
        });
        continue;
      }

      const descriptor = {
        subject_id: subject.id,
        subject_name: subject.name,
        lecture_no: lectureNo,
        file_path: filePath
      };
      deletedAudio.push(descriptor);
      if (!dryRun) {
        await fs.unlink(filePath);
      }
    }
  }

  for (const entry of existingAudioFiles) {
    const lectureKey = createLectureKey(entry.subject_id, entry.lecture_no);
    if (!successfulLectureKeys.has(lectureKey)) {
      keptAudio.push(entry);
    }
  }

  if (await pathExists(tempRoot)) {
    for (const subdirName of MANAGED_TEMP_SUBDIRS) {
      const targetPath = path.join(tempRoot, subdirName);
      if (!(await pathExists(targetPath))) {
        continue;
      }
      deletedTempDirectories.push(targetPath);
      if (!dryRun) {
        await fs.rm(targetPath, { recursive: true, force: true });
      }
    }
  }

  if (!successfulLectureKeys.size) {
    warnings.push("No successful lecture note uploads were found for MP3 cleanup.");
  }

  return {
    ok: true,
    dryRun,
    stage: "cleanup",
    weekNo,
    deleted_audio_count: deletedAudio.length,
    kept_audio_count: keptAudio.length,
    missing_audio_count: missingAudio.length,
    deleted_temp_dir_count: deletedTempDirectories.length,
    deleted_audio: deletedAudio,
    kept_audio: keptAudio,
    missing_audio: missingAudio,
    deleted_temp_dirs: deletedTempDirectories,
    warnings,
    summary: dryRun
      ? `예상 MP3 ${deletedAudio.length}개 삭제, 재시도용 MP3 ${keptAudio.length}개 유지, temp ${deletedTempDirectories.length}개 정리`
      : `MP3 ${deletedAudio.length}개 삭제, 재시도용 MP3 ${keptAudio.length}개 유지, temp ${deletedTempDirectories.length}개 정리`
  };
}

module.exports = {
  cleanupWeekArtifacts
};
