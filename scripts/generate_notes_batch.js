const fs = require("fs/promises");
const path = require("path");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const stateManager = require(path.join(__dirname, "..", "modules", "state_manager.js"));
const { generateLectureNote } = require(path.join(__dirname, "..", "modules", "note_generator.js"));
const { resolveDataDir, resolveSettingsPath } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const transcriptRoot = resolveSettingsPath(settings.whisper.transcript_dir);
const notesRoot = resolveDataDir("notes");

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

async function collectTranscriptFiles(targetWeek) {
  const files = [];
  const subjectDirs = await fs.readdir(transcriptRoot, { withFileTypes: true }).catch(() => []);

  for (const subjectDir of subjectDirs) {
    if (!subjectDir.isDirectory()) {
      continue;
    }

    const weekDir = path.join(transcriptRoot, subjectDir.name, `w${String(targetWeek).padStart(2, "0")}`);
    const entries = await fs.readdir(weekDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".json")) {
        files.push(path.join(weekDir, entry.name));
      }
    }
  }

  return files.sort();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const week = await stateManager.getCurrentWeek(args.week);
  const force = args.force === "true";
  const files = await collectTranscriptFiles(week);
  const results = [];

  for (const transcriptPath of files) {
    const relative = path.relative(transcriptRoot, transcriptPath).replace(/\.json$/, ".md");
    const outputPath = path.join(notesRoot, relative);
    const exists = await fs.stat(outputPath).catch(() => null);
    if (exists && !force) {
      results.push({ transcript_path: transcriptPath, output_path: outputPath, status: "skipped" });
      continue;
    }

    try {
      const result = await generateLectureNote({ transcriptPath, outputPath });
      results.push({
        transcript_path: transcriptPath,
        output_path: outputPath,
        status: "success",
        character_count: result.characterCount
      });
    } catch (error) {
      results.push({
        transcript_path: transcriptPath,
        output_path: outputPath,
        status: "failed",
        error: error.message
      });
    }
  }

  console.log(JSON.stringify({
    ok: results.every((entry) => entry.status !== "failed"),
    week,
    file_count: files.length,
    results
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}
