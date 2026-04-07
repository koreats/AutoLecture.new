const fs = require("fs/promises");
const path = require("path");

const { google } = require("googleapis");

const settings = require(path.join(__dirname, "..", "config", "settings.json"));

const projectRoot = path.resolve(__dirname, "..");

const GOOGLE_SCOPES = {
  calendar: [
    "https://www.googleapis.com/auth/calendar"
  ],
  drive: [
    "https://www.googleapis.com/auth/drive.file"
  ],
  driveCombined: [
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/drive.file"
  ]
};

function uniqueScopes(scopes) {
  return [...new Set((scopes || []).filter(Boolean).map((scope) => String(scope).trim()).filter(Boolean))];
}

function resolveProjectPath(relativePath) {
  return path.resolve(projectRoot, relativePath);
}

function getCalendarConfig() {
  const config = settings.google_calendar || {};
  if (!config.calendar_id) {
    throw new Error("Google Calendar calendar_id is missing in config/settings.json");
  }
  if (!config.credentials_path) {
    throw new Error("Google Calendar credentials_path is missing in config/settings.json");
  }
  if (!config.token_path) {
    throw new Error("Google Calendar token_path is missing in config/settings.json");
  }
  return config;
}

function getDriveConfig() {
  const calendarConfig = settings.google_calendar || {};
  const configured = settings.google_drive || {};
  const config = {
    credentials_path: configured.credentials_path || calendarConfig.credentials_path,
    token_path: configured.token_path || calendarConfig.token_path,
    root_folder_name: configured.root_folder_name || "AutoLecture",
    folder_paths: configured.folder_paths || {}
  };

  if (!config.credentials_path) {
    throw new Error("Google Drive credentials_path is missing in config/settings.json");
  }
  if (!config.token_path) {
    throw new Error("Google Drive token_path is missing in config/settings.json");
  }

  return config;
}

function getGoogleServiceConfig(serviceName) {
  if (serviceName === "calendar") {
    return getCalendarConfig();
  }
  if (serviceName === "drive") {
    return getDriveConfig();
  }
  throw new Error(`Unsupported Google service: ${serviceName}`);
}

function getServiceLabel(serviceName) {
  if (serviceName === "calendar") {
    return "Google Calendar";
  }
  if (serviceName === "drive") {
    return "Google Drive";
  }
  return "Google OAuth";
}

async function loadCredentials(serviceName) {
  const config = getGoogleServiceConfig(serviceName);
  const credentialsPath = resolveProjectPath(config.credentials_path);
  const raw = await fs.readFile(credentialsPath, "utf8");
  const parsed = JSON.parse(raw);
  const installed = parsed.installed || parsed.web;
  if (!installed?.client_id || !installed?.client_secret || !installed?.redirect_uris?.length) {
    throw new Error("Google OAuth credentials are incomplete in config/google_credentials.json");
  }
  return installed;
}

async function createOAuthClient(serviceName) {
  const credentials = await loadCredentials(serviceName);
  return new google.auth.OAuth2(
    credentials.client_id,
    credentials.client_secret,
    credentials.redirect_uris[0]
  );
}

async function loadSavedToken(serviceName) {
  const config = getGoogleServiceConfig(serviceName);
  const tokenPath = resolveProjectPath(config.token_path);
  const raw = await fs.readFile(tokenPath, "utf8").catch(() => null);
  if (!raw) {
    return null;
  }
  return JSON.parse(raw);
}

async function saveToken(serviceName, tokens) {
  const config = getGoogleServiceConfig(serviceName);
  const tokenPath = resolveProjectPath(config.token_path);
  await fs.mkdir(path.dirname(tokenPath), { recursive: true });
  await fs.writeFile(tokenPath, `${JSON.stringify(tokens, null, 2)}\n`, "utf8");
  return tokenPath;
}

function getStoredScopes(savedToken) {
  return uniqueScopes(String(savedToken?.scope || "").split(/\s+/));
}

function getMissingScopes(savedToken, requiredScopes) {
  const required = uniqueScopes(requiredScopes);
  const granted = new Set(getStoredScopes(savedToken));
  return required.filter((scope) => !granted.has(scope));
}

async function getAuthUrl({ serviceName, scopes }) {
  const client = await createOAuthClient(serviceName);
  return client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    scope: uniqueScopes(scopes)
  });
}

async function authorizeWithCode(code, { serviceName, scopes }) {
  if (!code) {
    throw new Error(`${getServiceLabel(serviceName)} authorization code is required. Run the auth-url command first, then retry with --code=YOUR_CODE.`);
  }
  const client = await createOAuthClient(serviceName);
  const { tokens } = await client.getToken(String(code).trim());
  client.setCredentials(tokens);
  const tokenPath = await saveToken(serviceName, tokens);
  return {
    client,
    tokenPath,
    scopes: uniqueScopes(scopes),
    granted_scopes: getStoredScopes(tokens)
  };
}

async function getAuthorizedClient({ serviceName, scopes }) {
  const client = await createOAuthClient(serviceName);
  const savedToken = await loadSavedToken(serviceName);
  const authUrl = await getAuthUrl({ serviceName, scopes });

  if (!savedToken) {
    throw new Error(`${getServiceLabel(serviceName)} OAuth is not completed. Open this URL and provide the code: ${authUrl}`);
  }

  const missingScopes = getMissingScopes(savedToken, scopes);
  if (missingScopes.length > 0) {
    throw new Error(`${getServiceLabel(serviceName)} token is missing required scopes (${missingScopes.join(", ")}). Reauthorize with this URL: ${authUrl}`);
  }

  client.setCredentials(savedToken);
  return client;
}

function isInsufficientScopeError(error) {
  const responseStatus = error?.response?.status || error?.code;
  const message = String(error?.response?.data?.error?.message || error?.message || "");
  const reason = String(error?.response?.data?.error?.errors?.[0]?.reason || "");

  return Number(responseStatus) === 403 && (
    /insufficient/i.test(message)
    || /ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(message)
    || /insufficientPermissions/i.test(reason)
  );
}

function isApiDisabledError(error) {
  const responseStatus = error?.response?.status || error?.code;
  const message = String(error?.response?.data?.error?.message || error?.message || "");
  const reason = String(error?.response?.data?.error?.errors?.[0]?.reason || error?.response?.data?.error?.status || "");

  return Number(responseStatus) === 403 && (
    /accessNotConfigured/i.test(reason)
    || /has not been used in project/i.test(message)
    || /is disabled/i.test(message)
  );
}

async function formatGoogleApiError(error, options = {}) {
  const serviceName = options.serviceName || "drive";
  const scopes = uniqueScopes(options.scopes || []);

  if (isInsufficientScopeError(error)) {
    const authUrl = await getAuthUrl({ serviceName, scopes });
    return new Error(`${getServiceLabel(serviceName)} token does not have the required scopes. Reauthorize with this URL: ${authUrl}`);
  }

  if (isApiDisabledError(error)) {
    const enableUrl = options.enableUrl || "https://console.cloud.google.com/apis/library/drive.googleapis.com";
    return new Error(`${getServiceLabel(serviceName)} API appears to be disabled in Google Cloud. Enable it manually, then retry: ${enableUrl}`);
  }

  return error;
}

module.exports = {
  GOOGLE_SCOPES,
  authorizeWithCode,
  createOAuthClient,
  formatGoogleApiError,
  getAuthUrl,
  getAuthorizedClient,
  getGoogleServiceConfig,
  getMissingScopes,
  getStoredScopes,
  loadCredentials,
  loadSavedToken,
  resolveProjectPath,
  saveToken,
  uniqueScopes
};
