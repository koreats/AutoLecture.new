const fs = require("fs/promises");
const path = require("path");
const TelegramBot = require("node-telegram-bot-api");

const settings = require(path.join(__dirname, "..", "config", "settings.json"));

const projectRoot = path.resolve(__dirname, "..");
const telegramSendLogPath = path.join(projectRoot, "data", "logs", "telegram_sends.jsonl");

let sendBot;

function getToken() {
  const token = settings.telegram?.bot_token;
  if (!token) {
    throw new Error("Telegram bot token is missing in config/settings.json");
  }
  return token;
}

function getChatId(overrideChatId) {
  const chatId = overrideChatId || settings.telegram?.chat_id;
  if (!chatId) {
    throw new Error("Telegram chat_id is missing in config/settings.json");
  }
  return String(chatId);
}

function getSendBot() {
  if (!sendBot) {
    sendBot = new TelegramBot(getToken(), { polling: false });
  }
  return sendBot;
}

function applyDryRunPrefix(text, dryRun) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return normalized;
  }
  if (!dryRun) {
    return normalized;
  }
  return normalized.startsWith("[DRY-RUN]") ? normalized : `[DRY-RUN] ${normalized}`;
}

function splitMessage(text, maxLength = 3900) {
  const input = String(text || "");
  if (!input) {
    return [];
  }
  if (input.length <= maxLength) {
    return [input];
  }

  const chunks = [];
  let remaining = input;
  while (remaining.length > maxLength) {
    let splitIndex = remaining.lastIndexOf("\n", maxLength);
    if (splitIndex < Math.floor(maxLength * 0.5)) {
      splitIndex = maxLength;
    }
    chunks.push(remaining.slice(0, splitIndex).trim());
    remaining = remaining.slice(splitIndex).trimStart();
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks.filter(Boolean);
}

async function appendSendLog(entry) {
  await fs.mkdir(path.dirname(telegramSendLogPath), { recursive: true });
  await fs.appendFile(telegramSendLogPath, `${JSON.stringify(entry)}\n`, "utf8");
}

async function send(text, options = {}) {
  if (!text) {
    throw new Error("Telegram message text is required");
  }

  const chatId = getChatId(options.chatId);
  const payload = { ...options };
  const normalizedText = applyDryRunPrefix(text, payload.dryRun === true);
  delete payload.chatId;
  delete payload.dryRun;

  try {
    const result = await getSendBot().sendMessage(chatId, normalizedText, payload);
    await appendSendLog({
      timestamp: new Date().toISOString(),
      message_id: result.message_id,
      ok: true,
      dry_run: options.dryRun === true,
      text_preview: normalizedText.slice(0, 100)
    });
    return result;
  } catch (error) {
    await appendSendLog({
      timestamp: new Date().toISOString(),
      ok: false,
      dry_run: options.dryRun === true,
      error: error.message,
      text_preview: normalizedText.slice(0, 100)
    }).catch(() => {});
    throw error;
  }
}

async function sendLong(text, options = {}) {
  const chunks = splitMessage(applyDryRunPrefix(text, options.dryRun === true));
  const results = [];
  for (const chunk of chunks) {
    results.push(await send(chunk, { ...options, dryRun: false }));
  }
  return results;
}

async function sendDocument(documentPath, options = {}) {
  if (!documentPath) {
    throw new Error("Telegram document path is required");
  }

  const resolvedPath = path.isAbsolute(documentPath)
    ? documentPath
    : path.resolve(projectRoot, documentPath);
  const stats = await fs.stat(resolvedPath).catch(() => null);
  if (!stats?.isFile()) {
    throw new Error(`Telegram document file was not found: ${resolvedPath}`);
  }

  const chatId = getChatId(options.chatId);
  const payload = { ...options };
  const caption = payload.caption ? applyDryRunPrefix(payload.caption, payload.dryRun === true) : undefined;
  const fileOptions = {};
  if (payload.filename) {
    fileOptions.filename = payload.filename;
  }
  if (payload.contentType) {
    fileOptions.contentType = payload.contentType;
  }
  delete payload.chatId;
  delete payload.dryRun;
  delete payload.filename;
  delete payload.contentType;
  if (caption) {
    payload.caption = caption.slice(0, 1024);
  }

  if (options.dryRun === true) {
    const simulated = {
      ok: true,
      message_id: null,
      document: {
        file_name: path.basename(resolvedPath),
        file_size: stats.size,
        file_id: null
      },
      dry_run: true,
      caption: payload.caption || null
    };
    await appendSendLog({
      timestamp: new Date().toISOString(),
      ok: true,
      dry_run: true,
      document_preview: path.basename(resolvedPath),
      caption_preview: (payload.caption || "").slice(0, 100)
    });
    return simulated;
  }

  try {
    const result = await getSendBot().sendDocument(chatId, resolvedPath, payload, fileOptions);
    await appendSendLog({
      timestamp: new Date().toISOString(),
      message_id: result.message_id,
      ok: true,
      dry_run: false,
      document_preview: result.document?.file_name || path.basename(resolvedPath),
      file_id: result.document?.file_id || null,
      caption_preview: (payload.caption || "").slice(0, 100)
    });
    return result;
  } catch (error) {
    await appendSendLog({
      timestamp: new Date().toISOString(),
      ok: false,
      dry_run: false,
      error: error.message,
      document_preview: path.basename(resolvedPath),
      caption_preview: (payload.caption || "").slice(0, 100)
    }).catch(() => {});
    throw error;
  }
}

module.exports = {
  send,
  sendDocument,
  sendLong,
  splitMessage
};
