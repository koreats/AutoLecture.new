const fs = require("fs/promises");
const path = require("path");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const stateManager = require(path.join(__dirname, "..", "modules", "state_manager.js"));
const { generateLectureNote } = require(path.join(__dirname, "..", "modules", "note_generator.js"));
const { resolveDataDir, resolveSettingsPath } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const transcriptRoot = resolveSettingsPath(settings.whisper.transcript_dir);
const notesRoot = resolveDataDir("notes");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function collectTranscriptFiles(targetWeek) {
  const results = [];
  const subjectDirs = await fs.readdir(transcriptRoot, { withFileTypes: true }).catch(() => []);

  for (const subjectDir of subjectDirs) {
    if (!subjectDir.isDirectory()) {
      continue;
    }

    const weekDir = path.join(transcriptRoot, subjectDir.name, `w${String(targetWeek).padStart(2, "0")}`);
    const entries = await fs.readdir(weekDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".json")) {
        results.push(path.join(weekDir, entry.name));
      }
    }
  }

  return results.sort();
}

async function main() {
  const targetWeek = await stateManager.getCurrentWeek();
  const processed = new Set();
  while (true) {
    const transcriptFiles = await collectTranscriptFiles(targetWeek);
    for (const transcriptPath of transcriptFiles) {
      if (processed.has(transcriptPath)) {
        continue;
      }

      const relative = path.relative(transcriptRoot, transcriptPath).replace(/\.json$/, ".md");
      const outputPath = path.join(notesRoot, relative);
      const exists = await fs.stat(outputPath).catch(() => null);
      if (exists) {
        processed.add(transcriptPath);
        continue;
      }

      try {
        const result = await generateLectureNote({ transcriptPath, outputPath });
        console.log(JSON.stringify({
          status: "success",
          transcript_path: transcriptPath,
          output_path: outputPath,
          character_count: result.characterCount
        }));
        processed.add(transcriptPath);
      } catch (error) {
        console.log(JSON.stringify({
          status: "failed",
          transcript_path: transcriptPath,
          output_path: outputPath,
          error: error.message
        }));
      }
    }

    if (processed.size >= 24) {
      break;
    }

    await sleep(60000);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ status: "fatal", error: error.message }));
    process.exitCode = 1;
  });
}
