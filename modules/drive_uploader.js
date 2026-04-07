const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");

const { google } = require("googleapis");

const {
  GOOGLE_SCOPES,
  authorizeWithCode: authorizeGoogleWithCode,
  formatGoogleApiError,
  getAuthUrl: getGoogleAuthUrl,
  getAuthorizedClient: getGoogleAuthorizedClient,
  getGoogleServiceConfig,
  resolveProjectPath
} = require(path.join(__dirname, "google_oauth.js"));

const DRIVE_ENABLE_URL = "https://console.cloud.google.com/apis/library/drive.googleapis.com";
const DRIVE_SCOPES = GOOGLE_SCOPES.driveCombined;

function getDriveConfig() {
  return getGoogleServiceConfig("drive");
}

function escapeDriveQueryValue(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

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

function splitFolderPath(folderPath) {
  return String(folderPath || "")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function resolveMimeType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  const mimeTypes = {
    ".pdf": "application/pdf",
    ".hwp": "application/x-hwp",
    ".hwpx": "application/haansofthwpx",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg"
  };
  return mimeTypes[extension] || "application/octet-stream";
}

async function getAuthUrl() {
  return getGoogleAuthUrl({
    serviceName: "drive",
    scopes: DRIVE_SCOPES
  });
}

async function authorizeWithCode(code) {
  return authorizeGoogleWithCode(code, {
    serviceName: "drive",
    scopes: DRIVE_SCOPES
  });
}

async function getAuthorizedClient() {
  return getGoogleAuthorizedClient({
    serviceName: "drive",
    scopes: DRIVE_SCOPES
  });
}

async function getDriveApi() {
  const auth = await getAuthorizedClient();
  return google.drive({ version: "v3", auth });
}

async function wrapDriveError(error) {
  throw await formatGoogleApiError(error, {
    serviceName: "drive",
    scopes: DRIVE_SCOPES,
    enableUrl: DRIVE_ENABLE_URL
  });
}

async function findFolderByName(folderName, parentId = null) {
  try {
    const drive = await getDriveApi();
    const conditions = [
      `name = '${escapeDriveQueryValue(folderName)}'`,
      "mimeType = 'application/vnd.google-apps.folder'",
      "trashed = false"
    ];
    if (parentId) {
      conditions.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
    }
    const response = await drive.files.list({
      q: conditions.join(" and "),
      fields: "files(id, name, webViewLink, parents)",
      pageSize: 10,
      includeItemsFromAllDrives: false,
      supportsAllDrives: false
    });
    return (response.data.files || [])[0] || null;
  } catch (error) {
    await wrapDriveError(error);
  }
}

async function createFolder(folderName, parentId = null) {
  try {
    const drive = await getDriveApi();
    const requestBody = {
      name: folderName,
      mimeType: "application/vnd.google-apps.folder"
    };
    if (parentId) {
      requestBody.parents = [parentId];
    }
    const response = await drive.files.create({
      requestBody,
      fields: "id, name, webViewLink, parents"
    });
    return response.data;
  } catch (error) {
    await wrapDriveError(error);
  }
}

async function ensureFolder(folderName, parentId = null) {
  const existing = await findFolderByName(folderName, parentId);
  if (existing) {
    return {
      created: false,
      ...existing
    };
  }

  const created = await createFolder(folderName, parentId);
  return {
    created: true,
    ...created
  };
}

async function ensureFolderPath(folderSegments, parentId = null) {
  const segments = Array.isArray(folderSegments) ? folderSegments.filter(Boolean) : splitFolderPath(folderSegments);
  let currentParentId = parentId;
  const resolvedFolders = [];

  for (const segment of segments) {
    const folder = await ensureFolder(segment, currentParentId);
    resolvedFolders.push(folder);
    currentParentId = folder.id;
  }

  return {
    folderId: currentParentId,
    folders: resolvedFolders
  };
}

async function getFileMetadata(fileId) {
  try {
    const drive = await getDriveApi();
    const response = await drive.files.get({
      fileId,
      fields: "id, name, mimeType, parents, webViewLink, webContentLink, size"
    });
    return response.data;
  } catch (error) {
    await wrapDriveError(error);
  }
}

async function uploadFile(options = {}) {
  const localFilePath = resolveProjectPath(options.filePath || options.file || "");
  const stats = await fsp.stat(localFilePath).catch(() => null);
  if (!stats?.isFile()) {
    throw new Error(`Upload file was not found: ${localFilePath}`);
  }

  const fileName = options.fileName || path.basename(localFilePath);
  const mimeType = options.mimeType || resolveMimeType(localFilePath);
  const folderSegments = Array.isArray(options.folderPath) ? options.folderPath : splitFolderPath(options.folderPath || "");
  const driveConfig = getDriveConfig();
  const rootFolderName = options.rootFolderName || driveConfig.root_folder_name;

  let parentFolderId = options.parentFolderId || null;
  const resolvedFolders = [];

  if (!parentFolderId && rootFolderName) {
    const rootFolder = await ensureFolder(rootFolderName, null);
    parentFolderId = rootFolder.id;
    resolvedFolders.push(rootFolder);
  }

  if (folderSegments.length) {
    const nested = await ensureFolderPath(folderSegments, parentFolderId);
    if (nested.folders.length) {
      resolvedFolders.push(...nested.folders);
      parentFolderId = nested.folderId;
    }
  }

  try {
    const drive = await getDriveApi();
    const requestBody = { name: fileName };
    if (parentFolderId) {
      requestBody.parents = [parentFolderId];
    }
    const response = await drive.files.create({
      requestBody,
      media: {
        mimeType,
        body: fs.createReadStream(localFilePath)
      },
      fields: "id, name, mimeType, parents, webViewLink, webContentLink, size"
    });

    return {
      ok: true,
      uploaded: true,
      file: response.data,
      local_file: localFilePath,
      folder_chain: resolvedFolders.map((folder) => ({
        id: folder.id,
        name: folder.name,
        created: folder.created === true,
        webViewLink: folder.webViewLink || null
      }))
    };
  } catch (error) {
    await wrapDriveError(error);
  }
}

async function inspectAuthorization() {
  try {
    const drive = await getDriveApi();
    const about = await drive.about.get({
      fields: "user(displayName,emailAddress),storageQuota(limit,usage)"
    });
    const sample = await drive.files.list({
      pageSize: 5,
      fields: "files(id, name, mimeType, webViewLink)"
    });

    return {
      ok: true,
      user: about.data.user || null,
      storage_quota: about.data.storageQuota || null,
      sample_files: sample.data.files || []
    };
  } catch (error) {
    await wrapDriveError(error);
  }
}

async function buildUploadDryRun(options = {}) {
  const localFilePath = resolveProjectPath(options.filePath || options.file || "");
  const stats = await fsp.stat(localFilePath).catch(() => null);
  if (!stats?.isFile()) {
    throw new Error(`Upload file was not found: ${localFilePath}`);
  }

  const driveConfig = getDriveConfig();
  const rootFolderName = options.rootFolderName || driveConfig.root_folder_name;
  const folderSegments = Array.isArray(options.folderPath) ? options.folderPath : splitFolderPath(options.folderPath || "");

  return {
    ok: true,
    dry_run: true,
    local_file: localFilePath,
    file_name: options.fileName || path.basename(localFilePath),
    mime_type: options.mimeType || resolveMimeType(localFilePath),
    size_bytes: stats.size,
    target_root_folder: rootFolderName || null,
    target_subfolders: folderSegments,
    note: "No network mutation was performed. Use upload without --dry-run=true to execute the Drive upload."
  };
}

async function main() {
  const [command] = process.argv.slice(2).filter((value) => !value.startsWith("--"));
  const args = parseArgs(process.argv.slice(2));

  if (command === "auth-url") {
    const authUrl = await getAuthUrl();
    console.log(JSON.stringify({
      ok: true,
      auth_url: authUrl,
      required_scopes: DRIVE_SCOPES,
      token_path: resolveProjectPath(getDriveConfig().token_path),
      next_step: "Open auth_url, approve Google Drive access once, then run auth-code with the returned code.",
      auth_code_command: "node modules/drive_uploader.js auth-code --code=YOUR_CODE",
      note: "The shared token file is reused by Calendar and Drive, so this one approval adds Drive scope to the existing token while preserving current Calendar access."
    }, null, 2));
    return;
  }

  if (command === "auth-code" || command === "exchange-code") {
    const result = await authorizeWithCode(args.code);
    console.log(JSON.stringify({
      ok: true,
      token_path: result.tokenPath,
      granted_scopes: result.granted_scopes
    }, null, 2));
    return;
  }

  if (command === "smoke") {
    const result = await inspectAuthorization();
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "upload") {
    if (!args.file) {
      throw new Error("Usage: node modules/drive_uploader.js upload --file=relative/path [--folder=foo/bar] [--dry-run=true]");
    }
    const result = args["dry-run"] === "true"
      ? await buildUploadDryRun({ filePath: args.file, fileName: args.name, folderPath: args.folder, rootFolderName: args["root-folder"] })
      : await uploadFile({ filePath: args.file, fileName: args.name, folderPath: args.folder, rootFolderName: args["root-folder"] });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error("Usage: node modules/drive_uploader.js <auth-url|auth-code|exchange-code|smoke|upload> [--code=...] [--file=...]");
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  authorizeWithCode,
  buildUploadDryRun,
  ensureFolder,
  ensureFolderPath,
  findFolderByName,
  getAuthUrl,
  getAuthorizedClient,
  getDriveApi,
  getDriveConfig,
  getFileMetadata,
  inspectAuthorization,
  uploadFile
};
