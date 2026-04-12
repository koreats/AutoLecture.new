const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

const TelegramBot = require("node-telegram-bot-api");
const { Client: NotionClient } = require("@notionhq/client");

const packageJson = require(path.join(__dirname, "..", "..", "package.json"));
const configLoader = require(path.join(__dirname, "..", "..", "modules", "config_loader.js"));
const profileManager = require(path.join(__dirname, "..", "..", "modules", "profile_manager.js"));
const stateManager = require(path.join(__dirname, "..", "..", "modules", "state_manager.js"));
const calendarSync = require(path.join(__dirname, "..", "..", "modules", "calendar_sync.js"));
const { sendJSON, sendError } = require(path.join(__dirname, "helpers.js"));

const startTime = Date.now();
const projectRoot = path.resolve(__dirname, "..", "..");
const logsDir = path.join(projectRoot, "data", "logs");

function pathExists(targetPath) {
  try {
    fs.accessSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function resolveSettingsPath(relativePath) {
  return profileManager.resolveSettingsPath(relativePath);
}

function detectLogType(filename) {
  const normalized = filename.toLowerCase();
  if (normalized.includes("navigation_failures")) return "navigation";
  if (normalized.includes("notion")) return "notion";
  if (normalized.includes("auth") || normalized.includes("login")) return "auth";
  if (normalized.includes("orchestrator")) return "orchestrator";
  if (normalized.includes("play_lectures") || normalized.includes("playback")) return "playback";
  if (normalized.includes("telegram")) return "telegram";
  if (normalized.includes("calendar")) return "calendar";
  if (normalized.includes("whisper")) return "whisper";
  return "other";
}

function extractWeek(filename) {
  const match = filename.match(/week(?:0)?(\d+)/i);
  return match ? Number(match[1]) : null;
}

function assertSafeLogFilename(filename) {
  if (!filename || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    const error = new Error("invalid log filename");
    error.statusCode = 400;
    throw error;
  }
}

async function listLogFiles() {
  const entries = await fsp.readdir(logsDir, { withFileTypes: true }).catch(() => []);
  const files = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const filePath = path.join(logsDir, entry.name);
    const stats = await fsp.stat(filePath);
    files.push({
      filename: entry.name,
      size_bytes: stats.size,
      modified_at: stats.mtime.toISOString(),
      type: detectLogType(entry.name),
      week: extractWeek(entry.name)
    });
  }

  files.sort((left, right) => Date.parse(right.modified_at) - Date.parse(left.modified_at));
  return files;
}

async function readLinesFromFile(filePath) {
  const content = await fsp.readFile(filePath, "utf8");
  return content.split(/\r?\n/).filter((line) => line.length > 0);
}

async function buildIntegrationsStatus() {
  const settings = configLoader.reload();
  const calendarCredentials = settings.google_calendar?.credentials_path ? resolveSettingsPath(settings.google_calendar.credentials_path) : null;
  const calendarToken = settings.google_calendar?.token_path ? resolveSettingsPath(settings.google_calendar.token_path) : null;
  const driveCredentials = settings.google_drive?.credentials_path ? resolveSettingsPath(settings.google_drive.credentials_path) : null;
  const driveToken = settings.google_drive?.token_path ? resolveSettingsPath(settings.google_drive.token_path) : null;

  return {
    services: [
      {
        id: "telegram",
        name: "Telegram Bot",
        status: settings.telegram?.bot_token && settings.telegram?.chat_id ? "configured" : "not_configured",
        details: {
          bot_token: Boolean(settings.telegram?.bot_token),
          chat_id: settings.telegram?.chat_id || null
        }
      },
      {
        id: "notion",
        name: "Notion",
        status: settings.notion?.integration_token ? "configured" : "not_configured",
        details: {
          integration_token: Boolean(settings.notion?.integration_token),
          notes_root_page_id: Boolean(settings.notion?.notes_root_page_id),
          notices_page_id: Boolean(settings.notion?.notices_page_id)
        }
      },
      {
        id: "google_calendar",
        name: "Google Calendar",
        status: settings.google_calendar?.calendar_id ? "configured" : "not_configured",
        details: {
          calendar_id: Boolean(settings.google_calendar?.calendar_id),
          credentials_file: Boolean(settings.google_calendar?.credentials_path),
          token_file: Boolean(settings.google_calendar?.token_path),
          token_exists: Boolean(calendarToken && pathExists(calendarToken)),
          credentials_exists: Boolean(calendarCredentials && pathExists(calendarCredentials))
        }
      },
      {
        id: "google_drive",
        name: "Google Drive",
        status: settings.google_drive?.root_folder_name ? "configured" : "not_configured",
        details: {
          credentials_file: Boolean(settings.google_drive?.credentials_path),
          token_file: Boolean(settings.google_drive?.token_path),
          token_exists: Boolean(driveToken && pathExists(driveToken)),
          credentials_exists: Boolean(driveCredentials && pathExists(driveCredentials)),
          root_folder_name: settings.google_drive?.root_folder_name || null
        }
      },
      {
        id: "whisper",
        name: "Whisper STT",
        status: settings.whisper?.model ? "configured" : "not_configured",
        details: {
          model: settings.whisper?.model || null,
          device: settings.whisper?.device || null,
          language: settings.whisper?.language || null
        }
      },
      {
        id: "llm",
        name: "LLM (노트 생성)",
        status: settings.llm?.provider ? (settings.llm?.api_key ? "configured" : "partial") : "not_configured",
        details: {
          provider: settings.llm?.provider || null,
          model: settings.llm?.model || null,
          api_key: Boolean(settings.llm?.api_key)
        }
      }
    ]
  };
}

async function runIntegrationTest(serviceId) {
  const settings = configLoader.reload();
  const tested_at = new Date().toISOString();

  try {
    if (serviceId === "telegram") {
      if (!settings.telegram?.bot_token) {
        return { service: serviceId, test_result: "not_configured", details: {}, tested_at };
      }
      const bot = new TelegramBot(settings.telegram.bot_token, { polling: false });
      const me = await bot.getMe();
      return {
        service: serviceId,
        test_result: "success",
        details: { bot_name: me.username || me.first_name || null },
        tested_at
      };
    }

    if (serviceId === "notion") {
      if (!settings.notion?.integration_token) {
        return { service: serviceId, test_result: "not_configured", details: {}, tested_at };
      }
      const notion = new NotionClient({ auth: settings.notion.integration_token });
      const me = await notion.users.me({});
      return {
        service: serviceId,
        test_result: "success",
        details: { object: me.object, type: me.type },
        tested_at
      };
    }

    if (serviceId === "google_calendar") {
      if (!settings.google_calendar?.calendar_id) {
        return { service: serviceId, test_result: "not_configured", details: {}, tested_at };
      }
      const events = await calendarSync.listUpcomingEvents(1);
      return {
        service: serviceId,
        test_result: "success",
        details: { upcoming_events: events.length },
        tested_at
      };
    }

    return { service: serviceId, test_result: "test_not_available", details: {}, tested_at };
  } catch (error) {
    return {
      service: serviceId,
      test_result: "failed",
      details: { error: error.message },
      tested_at
    };
  }
}

async function buildSystemStatus() {
  const [state, activeProfile, logs] = await Promise.all([
    stateManager.load(),
    Promise.resolve(profileManager.getActiveProfile()),
    listLogFiles()
  ]);
  const latestOrchestrator = logs.find((entry) => entry.type === "orchestrator");
  const statePath = stateManager.getStatePath();
  const stateStats = await fsp.stat(statePath).catch(() => null);

  return {
    orchestrator: {
      status: state.status || "idle",
      current_week: state.current_week || null,
      last_run: latestOrchestrator?.modified_at || state.updated_at || null,
      last_error: state.last_error || null
    },
    server: {
      uptime_seconds: Math.floor((Date.now() - startTime) / 1000),
      memory_mb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      pid: process.pid,
      port: Number(process.env.AUTOLECTURE_PORT || 3847)
    },
    data: {
      state_json_size: stateStats?.size || 0,
      state_updated_at: state.updated_at || null,
      data_layout: activeProfile.data_layout
    },
    profile: {
      active_profile_id: activeProfile.active_profile_id,
      profiles_count: profileManager.listProfiles().length
    }
  };
}

async function buildSystemErrors() {
  const state = await stateManager.load();
  const logs = await listLogFiles();
  const failureFiles = logs.filter((entry) => entry.filename.includes("failures") && entry.filename.endsWith(".jsonl")).slice(0, 5);
  const errors = [];

  if (state.last_error) {
    errors.push({
      source: "state.json",
      error: state.last_error,
      timestamp: state.updated_at || null
    });
  }

  for (const file of failureFiles) {
    const lines = await readLinesFromFile(path.join(logsDir, file.filename));
    const parsed = lines.slice(-20).map((line) => {
      try {
        const payload = JSON.parse(line);
        return {
          url: payload.currentUrl || payload.responseUrl || null,
          error: payload.errorMessage || payload.error || null,
          timestamp: payload.timestamp || null,
          stage: payload.stage || null
        };
      } catch {
        return null;
      }
    }).filter(Boolean);

    errors.push({
      source: `log:${file.filename}`,
      errors: parsed,
      count: parsed.length
    });
  }

  return { errors };
}

module.exports = function registerSystemRoutes(router) {
  router.get("/api/health", (_req, res) => {
    sendJSON(res, {
      status: "ok",
      uptime: Math.floor((Date.now() - startTime) / 1000),
      version: packageJson.version
    });
  });

  router.get("/api/integrations", async (_req, res) => {
    sendJSON(res, await buildIntegrationsStatus());
  });

  router.post("/api/integrations/:serviceId/test", async (req, res) => {
    sendJSON(res, await runIntegrationTest(req.params.serviceId));
  });

  router.get("/api/system/status", async (_req, res) => {
    sendJSON(res, await buildSystemStatus());
  });

  router.get("/api/system/logs", async (req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const type = String(req.query.type || "").trim().toLowerCase();
    const logs = await listLogFiles();
    const filtered = logs.filter((entry) => !type || entry.type === type);
    sendJSON(res, {
      logs: filtered.slice(0, limit),
      total: filtered.length
    });
  });

  router.get("/api/system/logs/:filename", async (req, res) => {
    try {
      assertSafeLogFilename(req.params.filename);
    } catch (error) {
      sendError(res, error.message, error.statusCode || 400);
      return;
    }

    const filePath = path.join(logsDir, req.params.filename);
    if (!pathExists(filePath)) {
      sendError(res, `log not found: ${req.params.filename}`, 404);
      return;
    }

    const limit = Math.min(500, Math.max(1, Number(req.query.lines) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const lines = await readLinesFromFile(filePath);
    const endExclusive = Math.max(lines.length - offset, 0);
    const start = Math.max(endExclusive - limit, 0);
    const selected = lines.slice(start, endExclusive);

    sendJSON(res, {
      filename: req.params.filename,
      lines: selected,
      total_lines: lines.length,
      showing: {
        offset,
        count: selected.length
      }
    });
  });

  router.get("/api/system/errors", async (_req, res) => {
    sendJSON(res, await buildSystemErrors());
  });
};

module.exports.buildIntegrationsStatus = buildIntegrationsStatus;
module.exports.buildSystemStatus = buildSystemStatus;
