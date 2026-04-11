const fs = require("fs/promises");
const path = require("path");
const { resolveDataDir } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const transcriptRoot = resolveDataDir("transcripts");
const noteRoot = resolveDataDir("notes");

async function collectFiles(rootDir, extension) {
  const results = [];

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(extension)) {
        results.push(fullPath);
      }
    }
  }

  await walk(rootDir);
  return results.sort();
}

async function summarizeTranscripts() {
  const files = await collectFiles(transcriptRoot, ".json");
  const results = [];

  for (const file of files) {
    const payload = JSON.parse(await fs.readFile(file, "utf8"));
    const metadata = payload.metadata || {};
    results.push({
      path: file,
      subject: metadata.subject,
      week: metadata.week,
      lecture: metadata.lecture,
      duration_sec: metadata.duration_sec,
      elapsed_sec: metadata.elapsed_sec,
      actual_device: metadata.actual_device,
      segment_count: (payload.segments || []).length,
      text_length: (payload.full_text || "").length
    });
  }

  return results;
}

async function summarizeNotes() {
  const files = await collectFiles(noteRoot, ".md");
  const results = [];

  for (const file of files) {
    const text = await fs.readFile(file, "utf8");
    results.push({
      path: file,
      char_count: text.length,
      has_overview: text.includes("강의 개요"),
      has_concepts: text.includes("핵심 개념"),
      has_details: text.includes("세부 내용 정리"),
      has_terms: text.includes("중요 용어"),
      has_summary: text.includes("한 줄 요약")
    });
  }

  return results;
}

async function main() {
  const transcripts = await summarizeTranscripts();
  const notes = await summarizeNotes();

  console.log(JSON.stringify({
    transcripts: {
      count: transcripts.length,
      results: transcripts
    },
    notes: {
      count: notes.length,
      results: notes
    }
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}
