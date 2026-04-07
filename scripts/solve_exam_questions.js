const fs = require("fs/promises");
const path = require("path");

const { solveExamSession } = require(path.join(__dirname, "..", "modules", "exam_solver.js"));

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

function parsePositiveInteger(value, defaultValue = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : defaultValue;
}

function resolveProjectPath(relativeOrAbsolutePath) {
  if (!relativeOrAbsolutePath) {
    return null;
  }
  return path.isAbsolute(relativeOrAbsolutePath)
    ? relativeOrAbsolutePath
    : path.resolve(projectRoot, relativeOrAbsolutePath);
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const subjectId = args["subject-id"] || "";
  if (!subjectId) {
    throw new Error("Usage: node scripts/solve_exam_questions.js --subject-id=subj_01 [--image=...|--input-dir=...|--input-cache=...]");
  }

  const result = await solveExamSession({
    subjectId,
    image: args.image || null,
    inputDir: args["input-dir"] || null,
    inputCachePath: args["input-cache"] || null,
    maxQuestions: parsePositiveInteger(args["max-questions"], 30),
    allowWeb: parseBooleanOption(args["allow-web"], false),
    dryRun: parseBooleanOption(args["dry-run"], false),
    sessionId: args["session-id"] || null,
    sessionLabel: args["session-label"] || null,
    ocrLang: args["ocr-lang"] || null,
    ocrPsm: parsePositiveInteger(args["ocr-psm"], 6)
  });

  const cachePath = await writeOutputCache(args["cache-path"], result);
  const outputFormat = String(args["output-format"] || "json").trim().toLowerCase();
  if (outputFormat === "md") {
    const markdownPath = resolveProjectPath(result.answers_markdown_path);
    const markdown = await fs.readFile(markdownPath, "utf8");
    process.stdout.write(markdown);
    if (cachePath) {
      process.stdout.write(`\n[cache] ${path.relative(projectRoot, cachePath).replace(/\\/g, "/")}\n`);
    }
    return;
  }

  console.log(JSON.stringify({
    ...result,
    cache_path: cachePath ? path.relative(projectRoot, cachePath).replace(/\\/g, "/") : null
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}
