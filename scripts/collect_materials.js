const fs = require("fs/promises");
const path = require("path");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const stateManager = require(path.join(__dirname, "..", "modules", "state_manager.js"));
const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const telegram = require(path.join(__dirname, "..", "modules", "telegram_handler.js"));
const notionUploader = require(path.join(__dirname, "..", "modules", "notion_uploader.js"));
const driveUploader = require(path.join(__dirname, "..", "modules", "drive_uploader.js"));
const materialIndexer = require(path.join(__dirname, "..", "modules", "material_indexer.js"));
const { appendDiagnosticLog, captureNavigationFailure } = require(path.join(__dirname, "..", "modules", "navigation_diagnostics.js"));
const { assessSubjectRoomEntry } = require(path.join(__dirname, "..", "modules", "subject_room_entry.js"));
const { ensureAuthenticatedSession, openSubjectLectureRoom, saveCookies } = require(path.join(__dirname, "play_lectures.js"));
const { resolveDataFile, resolveSettingsPath } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const projectRoot = path.resolve(__dirname, "..");
const materialConfig = materialIndexer.getMaterialConfig();
const materialsHistoryPath = resolveSettingsPath(materialConfig.historyFile);
const latestMaterialsSummaryPath = resolveSettingsPath(materialConfig.reportFile);
const materialRoomPath = "/atnlcSubj/lectRecsroom/list";

function isClosedPageError(error) {
  return /Target page, context or browser has been closed/i.test(String(error?.message || error || ""));
}

function createEmptyMaterialsHistory() {
  return {
    last_sync: null,
    processed_materials: []
  };
}

async function loadMaterialsHistory() {
  try {
    const raw = await fs.readFile(materialsHistoryPath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      last_sync: parsed.last_sync || null,
      processed_materials: Array.isArray(parsed.processed_materials) ? parsed.processed_materials : []
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return createEmptyMaterialsHistory();
    }
    throw error;
  }
}

async function saveMaterialsHistory(history) {
  await fs.mkdir(path.dirname(materialsHistoryPath), { recursive: true });
  await fs.writeFile(materialsHistoryPath, `${JSON.stringify(history, null, 2)}\n`, "utf8");
}

function buildExternalSyncFailureLogPath(date = new Date()) {
  return resolveDataFile(`logs/external_sync_failures_${date.toISOString().slice(0, 10)}.jsonl`);
}

async function appendExternalSyncFailureLog(entry = {}) {
  const logPath = buildExternalSyncFailureLogPath();
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.appendFile(logPath, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    source: "collect_materials",
    ...entry
  })}\n`, "utf8");
  return logPath;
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

function normalizeDate(value) {
  const match = String(value || "").match(/\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : String(value || "").trim();
}

function materialHistoryKey(subjectId, materialKeyOrId) {
  return `${subjectId}:${materialKeyOrId}`;
}

function getMaterialHistoryAliases(material = {}) {
  const aliases = [];
  if (material.material_key) {
    aliases.push(material.material_key);
  }
  if (material.material_id) {
    aliases.push(String(material.material_id));
  }
  if (material.title) {
    aliases.push(String(material.title));
  }
  return [...new Set(aliases.filter(Boolean))];
}

function resolveRelativePath(targetPath) {
  if (!targetPath) {
    return null;
  }
  return path.isAbsolute(targetPath) ? targetPath : path.resolve(projectRoot, targetPath);
}

function buildStoredFileName(fileName, index) {
  const extension = path.extname(String(fileName || ""));
  const baseName = path.basename(String(fileName || `material-${index + 1}`), extension)
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || `material-${index + 1}`;
  return `${String(index + 1).padStart(2, "0")}_${baseName}${extension}`;
}

function normalizeControlText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/다운로드/g, "")
    .replace(/미리보기/g, "")
    .replace(/파일/g, "")
    .replace(/자료/g, "")
    .trim();
}

function deriveFileName(rowText, clickText, index) {
  const normalizedClick = normalizeControlText(clickText);
  const candidates = [
    normalizeControlText(rowText).replace(normalizedClick, "").trim(),
    normalizeControlText(rowText),
    normalizedClick
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate && candidate !== "다운로드") {
      return candidate;
    }
  }
  return `material-${index + 1}`;
}

function isPreviewControlText(value) {
  return /미리보기/i.test(String(value || "").trim());
}

async function readAnyAttribute(locator, names = []) {
  for (const name of names) {
    const value = await locator.getAttribute(name).catch(() => null);
    if (value) {
      return value;
    }
  }
  return null;
}

function resolveSubjectTargets(subjectId) {
  if (!subjectId) {
    return [...(settings.subjects || [])];
  }
  const subject = (settings.subjects || []).find((entry) => entry.id === subjectId);
  if (!subject) {
    throw new Error(`Unknown subject id: ${subjectId}`);
  }
  return [subject];
}

function buildMaterialsPageUrl(pageId) {
  return pageId ? `https://notion.so/${pageId}` : null;
}

async function loadCachedMaterialPayload(cachePath) {
  const resolvedPath = resolveRelativePath(cachePath);
  if (!resolvedPath) {
    throw new Error("Cache path is required.");
  }
  const payload = JSON.parse(await fs.readFile(resolvedPath, "utf8"));
  if (Array.isArray(payload)) {
    return {
      cache_path: resolvedPath,
      materials: payload
    };
  }
  return {
    cache_path: resolvedPath,
    materials: Array.isArray(payload.materials) ? payload.materials : []
  };
}

async function saveCachedMaterialPayload(cachePath, materials, metadata = {}) {
  const resolvedPath = resolveRelativePath(cachePath);
  if (!resolvedPath) {
    return null;
  }
  await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
  await fs.writeFile(resolvedPath, `${JSON.stringify({
    saved_at: new Date().toISOString(),
    count: materials.length,
    metadata,
    materials
  }, null, 2)}\n`, "utf8");
  return resolvedPath;
}

function mergeProcessedMaterials(existingMaterials, nextMaterials) {
  const merged = new Map();
  for (const material of existingMaterials || []) {
    merged.set(materialHistoryKey(material.subject_id, material.material_key || material.material_id || material.title), material);
  }
  for (const material of nextMaterials || []) {
    merged.set(materialHistoryKey(material.subject_id, material.material_key || material.material_id || material.title), material);
  }
  return [...merged.values()].sort((left, right) => {
    const leftDate = new Date(left.date || left.processed_at || 0).getTime();
    const rightDate = new Date(right.date || right.processed_at || 0).getTime();
    return rightDate - leftDate;
  });
}

function extractDetailMetadata(lines) {
  const joined = lines.join(" ");
  const author = lines.find((line) => /\((교수|조교)\)/.test(line)) || "";
  return {
    author: author.trim(),
    date: normalizeDate(joined)
  };
}

async function openSubjectMaterialsPage(page, subject) {
  try {
    await openSubjectLectureRoom(page, subject);
  } catch (error) {
    await captureNavigationFailure(page, {
      stage: "subject_entry",
      subjectId: subject?.id,
      subjectName: subject?.name,
      error,
      attemptNo: null
    });
    throw error;
  }

  let assessment = await assessSubjectRoomEntry(page);
  if (!assessment.ok) {
    const error = new Error(`Subject room assessment failed before materials entry: ${assessment.reason || "unknown"}`);
    await captureNavigationFailure(page, {
      stage: "subject_entry",
      subjectId: subject?.id,
      subjectName: subject?.name,
      error,
      attemptNo: 0
    });
    throw error;
  }

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (page.url().includes(materialRoomPath)) {
      await page.waitForFunction((selector) => {
        return Array.from(document.querySelectorAll(selector)).some((element) => {
          const htmlElement = element;
          return Boolean(htmlElement && htmlElement.offsetParent !== null);
        });
      }, selectors.materials.list_row, { timeout: 30000 });
      return;
    }

    const menuLocator = page.locator(selectors.materials.menu_tab);
    const menuCount = await menuLocator.count().catch(() => 0);
    let menu = null;
    for (let index = 0; index < menuCount; index += 1) {
      const candidate = menuLocator.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        menu = candidate;
        break;
      }
    }

    if (menu) {
      try {
        await Promise.allSettled([
          page.waitForURL((url) => url.toString().includes(materialRoomPath), { timeout: 30000 }),
          menu.click({ force: true })
        ]);
        await page.waitForLoadState("domcontentloaded").catch(() => {});
        await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
        await page.waitForFunction((selector) => {
          return Array.from(document.querySelectorAll(selector)).some((element) => {
            const htmlElement = element;
            return Boolean(htmlElement && htmlElement.offsetParent !== null);
          });
        }, selectors.materials.list_row, { timeout: 30000 });
        return;
      } catch (error) {
        await captureNavigationFailure(page, {
          stage: "material_menu",
          subjectId: subject?.id,
          subjectName: subject?.name,
          error,
          attemptNo: attempt
        });
      }
    } else {
      await captureNavigationFailure(page, {
        stage: "material_menu",
        subjectId: subject?.id,
        subjectName: subject?.name,
        error: new Error("Materials menu selector not visible"),
        attemptNo: attempt
      });
    }

    if (attempt >= 2) {
      break;
    }

    try {
      await openSubjectLectureRoom(page, subject);
    } catch (error) {
      await captureNavigationFailure(page, {
        stage: "subject_entry",
        subjectId: subject?.id,
        subjectName: subject?.name,
        error,
        attemptNo: attempt
      });
    }

    assessment = await assessSubjectRoomEntry(page);
    if (!assessment.ok) {
      await captureNavigationFailure(page, {
        stage: "subject_entry",
        subjectId: subject?.id,
        subjectName: subject?.name,
        error: new Error(`Subject room reassessment failed before materials retry: ${assessment.reason || "unknown"}`),
        attemptNo: attempt
      });
    }
  }

  try {
    const response = await page.goto(`https://lms.kcu.ac${materialRoomPath}`, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    const responsePreview = response
      ? String(await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300)
      : null;
    await appendDiagnosticLog({
      timestamp: new Date().toISOString(),
      stage: "material_url_fallback",
      subjectId: subject?.id || null,
      subjectName: subject?.name || null,
      attemptNo: 3,
      currentUrl: page.url(),
      responseStatus: response?.status?.() ?? null,
      responseUrl: response?.url?.() ?? null,
      responsePreview
    });
    await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
    await page.waitForFunction((selector) => {
      return Array.from(document.querySelectorAll(selector)).some((element) => {
        const htmlElement = element;
        return Boolean(htmlElement && htmlElement.offsetParent !== null);
      });
    }, selectors.materials.list_row, { timeout: 30000 });
    return;
  } catch (error) {
    await captureNavigationFailure(page, {
      stage: "material_menu",
      subjectId: subject?.id,
      subjectName: subject?.name,
      error,
      attemptNo: 3
    });
    throw error;
  }
}

async function collectMaterialSummaries(page) {
  const rowCount = await page.locator(selectors.materials.list_row).count();
  const materials = [];
  for (let index = 0; index < rowCount; index += 1) {
    const row = page.locator(selectors.materials.list_row).nth(index);
    if (!(await row.isVisible().catch(() => false))) {
      continue;
    }
    const titleCell = row.locator(selectors.materials.title_cell).first();
    const titleLink = row.locator(selectors.materials.title_link).first();
    if (!(await titleCell.count().catch(() => 0))) {
      continue;
    }
    const title = (await titleLink.innerText().catch(async () => titleCell.innerText().catch(() => ""))).replace(/\s+/g, " ").trim();
    if (!title) {
      continue;
    }
    const downloadButtonCount = await row.locator(`${selectors.materials.download_cell} ${selectors.materials.download_button}`).count().catch(() => 0);
    const materialId = await readAnyAttribute(titleCell, [
      "data-bbs-seq",
      "data-seq",
      "data-file-id",
      "data-board-seq"
    ]) || await readAnyAttribute(titleLink, [
      "data-bbs-seq",
      "data-seq",
      "data-file-id",
      "data-board-seq"
    ]);
    const dateText = await row.locator(selectors.materials.date_cell).first().innerText().catch(() => "");
    materials.push({
      rowIndex: index,
      material_id: materialId || null,
      title,
      date: normalizeDate(dateText),
      has_files: downloadButtonCount > 0
    });
  }
  return materials;
}

async function collectMaterialFilesFromListRow(page, summary, material, options = {}) {
  if (!summary?.has_files) {
    return [];
  }
  const allRows = page.locator(selectors.materials.list_row);
  const rowCount = await allRows.count().catch(() => 0);
  let row = null;
  for (let index = 0; index < rowCount; index += 1) {
    const candidate = allRows.nth(index);
    if (!(await candidate.isVisible().catch(() => false))) {
      continue;
    }
    const candidateTitle = (await candidate.locator(selectors.materials.title_cell).first().innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (candidateTitle === summary.title) {
      row = candidate;
      break;
    }
  }
  if (!row) {
    row = allRows.nth(summary.rowIndex);
  }

  const buttonLocator = row.locator(`${selectors.materials.download_cell} ${selectors.materials.download_button}`);
  const buttonCount = await buttonLocator.count().catch(() => 0);
  if (!buttonCount) {
    return [];
  }

  const directories = await materialIndexer.ensureMaterialDirectories(material);
  const files = [];
  const maxFiles = parsePositiveInteger(options.maxFiles, 0);
  let fileIndex = 0;

  for (let index = 0; index < buttonCount; index += 1) {
    const freshRow = row;
    const button = freshRow.locator(`${selectors.materials.download_cell} ${selectors.materials.download_button}`).nth(index);
    await button.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
    const clickText = (await button.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (isPreviewControlText(clickText)) {
      continue;
    }
    if (maxFiles > 0 && fileIndex >= maxFiles) {
      break;
    }
    const rowText = (await row.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    const sourceUrl = await readAnyAttribute(button, ["data-file-id", "href", "data-seq"]);
    try {
      const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
      await button.click({ force: true });
      const download = await downloadPromise;
      const suggestedName = String(download.suggestedFilename() || deriveFileName(rowText, clickText, fileIndex)).trim();
      const savedName = buildStoredFileName(suggestedName, fileIndex);
      const absolutePath = path.join(directories.originalDir, savedName);
      await download.saveAs(absolutePath);
      const stats = await fs.stat(absolutePath).catch(() => null);
      files.push({
        index: fileIndex,
        original_name: suggestedName,
        saved_name: savedName,
        source_url: sourceUrl,
        local_path: materialIndexer.toRelativeProjectPath(absolutePath),
        mime_type: null,
        size_bytes: stats?.size || null,
        download: {
          status: "downloaded",
          downloaded_at: new Date().toISOString(),
          error: null
        }
      });
    } catch (error) {
      if (isClosedPageError(error)) {
        throw error;
      }
      files.push({
        index: fileIndex,
        original_name: deriveFileName(rowText, clickText, fileIndex),
        saved_name: null,
        source_url: sourceUrl,
        local_path: null,
        mime_type: null,
        size_bytes: null,
        download: {
          status: "failed",
          downloaded_at: null,
          error: error.message
        }
      });
    }
    fileIndex += 1;
  }

  return files;
}

async function collectMaterialFilesFromDetail(page, material, options = {}) {
  const rowLocator = page.locator(selectors.materials.detail_file_rows);
  const rowCount = await rowLocator.count().catch(() => 0);
  if (!rowCount) {
    return [];
  }

  const directories = await materialIndexer.ensureMaterialDirectories(material);
  const targets = [];
  for (let index = 0; index < rowCount; index += 1) {
    const row = rowLocator.nth(index);
    const rowText = (await row.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    const linkLocator = row.locator(selectors.materials.detail_file_link);
    const buttonLocator = row.locator(selectors.materials.detail_file_button);
    const linkCount = await linkLocator.count().catch(() => 0);
    const buttonCount = await buttonLocator.count().catch(() => 0);
    for (let linkIndex = 0; linkIndex < linkCount; linkIndex += 1) {
      targets.push({ rowText, target: linkLocator.nth(linkIndex), sourceType: "link" });
    }
    for (let buttonIndex = 0; buttonIndex < buttonCount; buttonIndex += 1) {
      targets.push({ rowText, target: buttonLocator.nth(buttonIndex), sourceType: "button" });
    }
  }

  const maxFiles = parsePositiveInteger(options.maxFiles, 0);
  const files = [];
  let fileIndex = 0;
  for (const { rowText, target, sourceType } of targets) {
    const clickText = (await target.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (isPreviewControlText(clickText)) {
      continue;
    }
    if (maxFiles > 0 && fileIndex >= maxFiles) {
      break;
    }
    const sourceUrl = sourceType === "link"
      ? await target.getAttribute("href").catch(() => null)
      : await readAnyAttribute(target, ["data-file-id", "data-seq"]);
    try {
      const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
      await target.click({ force: true });
      const download = await downloadPromise;
      const suggestedName = String(download.suggestedFilename() || deriveFileName(rowText, clickText, fileIndex)).trim();
      const savedName = buildStoredFileName(suggestedName, fileIndex);
      const absolutePath = path.join(directories.originalDir, savedName);
      await download.saveAs(absolutePath);
      const stats = await fs.stat(absolutePath).catch(() => null);
      files.push({
        index: fileIndex,
        original_name: suggestedName,
        saved_name: savedName,
        source_url: sourceUrl,
        local_path: materialIndexer.toRelativeProjectPath(absolutePath),
        mime_type: null,
        size_bytes: stats?.size || null,
        download: {
          status: "downloaded",
          downloaded_at: new Date().toISOString(),
          error: null
        }
      });
    } catch (error) {
      if (isClosedPageError(error)) {
        throw error;
      }
      files.push({
        index: fileIndex,
        original_name: deriveFileName(rowText, clickText, fileIndex),
        saved_name: null,
        source_url: sourceUrl,
        local_path: null,
        mime_type: null,
        size_bytes: null,
        download: {
          status: "failed",
          downloaded_at: null,
          error: error.message
        }
      });
    }
    fileIndex += 1;
  }
  return files;
}

async function collectMaterialDetail(page, summary, subject, options = {}) {
  const row = page.locator(selectors.materials.list_row).nth(summary.rowIndex);
  const titleLink = row.locator(selectors.materials.title_link).first();
  const hasTitleLink = (await titleLink.count().catch(() => 0)) > 0;

  if (hasTitleLink) {
    await titleLink.click({ force: true });
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
  }

  const title = hasTitleLink
    ? await page.locator(selectors.materials.detail_title).first().innerText().catch(() => summary.title)
    : summary.title;
  const metaLines = hasTitleLink
    ? await page.locator(selectors.materials.detail_meta_cells).allInnerTexts().catch(() => [])
    : [];
  const meta = extractDetailMetadata(metaLines);
  const content = hasTitleLink
    ? (await page.locator(selectors.materials.detail_content).first().innerText().catch(() => "")).replace(/\s+\n/g, "\n").trim()
    : "";

  const material = {
    subject_id: subject.id,
    subject_name: subject.name,
    material_id: String(metaLines.find((line) => /게시글 번호/.test(line)) || "").replace(/[^0-9]/g, "") || summary.material_id || null,
    title: String(title || summary.title).replace(/\s+/g, " ").trim(),
    date: meta.date || summary.date,
    author: meta.author || "",
    content,
    url: page.url(),
    files: []
  };
  material.material_key = materialIndexer.buildMaterialKey(material);
  material.files = hasTitleLink
    ? await collectMaterialFilesFromDetail(page, material, options)
    : [];
  material.file_count = material.files.length;

  if (hasTitleLink) {
    const listButton = page.locator(selectors.materials.detail_list_button).first();
    if (await listButton.count().catch(() => 0)) {
      try {
        await listButton.click();
        await page.waitForLoadState("domcontentloaded").catch(() => {});
      } catch (error) {
        if (isClosedPageError(error)) {
          throw error;
        }
        await page.goto(`https://lms.kcu.ac${materialRoomPath}`, {
          waitUntil: "domcontentloaded",
          timeout: 60000
        });
      }
    } else {
      try {
        await page.goBack({ waitUntil: "domcontentloaded" });
      } catch (error) {
        if (isClosedPageError(error)) {
          throw error;
        }
        await page.goto(`https://lms.kcu.ac${materialRoomPath}`, {
          waitUntil: "domcontentloaded",
          timeout: 60000
        });
      }
    }
    await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
    await page.waitForFunction((selector) => {
      return Array.from(document.querySelectorAll(selector)).some((element) => {
        const htmlElement = element;
        return Boolean(htmlElement && htmlElement.offsetParent !== null);
      });
    }, selectors.materials.list_row, { timeout: 30000 });
  }

  return material;
}

async function collectNewMaterialsForSubject(page, subject, historyMap, options = {}) {
  await openSubjectMaterialsPage(page, subject);
  const summaries = await collectMaterialSummaries(page);
  const collected = [];
  const materialIdFilter = options.materialId ? String(options.materialId) : null;
  const requireFiles = options.requireFiles === true;
  const maxMaterials = parsePositiveInteger(options.maxMaterials, 0);
  const ignoreHistory = options.ignoreHistory === true;

  for (const summary of summaries) {
    if (materialIdFilter && String(summary.material_id) !== materialIdFilter) {
      continue;
    }
    const candidateKey = materialHistoryKey(subject.id, summary.material_id || summary.title);
    if (!ignoreHistory && historyMap.has(candidateKey)) {
      continue;
    }
    const detail = await collectMaterialDetail(page, summary, subject, options);
    detail.material_id = detail.material_id || summary.material_id || `${subject.id}-${summary.title}`;
    detail.material_key = materialIndexer.buildMaterialKey(detail);
    if ((!Array.isArray(detail.files) || detail.files.length === 0) && summary.has_files) {
      detail.files = await collectMaterialFilesFromListRow(page, summary, detail, options);
      detail.file_count = detail.files.length;
    }
    if (requireFiles && (!Array.isArray(detail.files) || detail.files.length === 0)) {
      continue;
    }
    collected.push(detail);
    if (maxMaterials > 0 && collected.length >= maxMaterials) {
      break;
    }
  }

  return collected;
}

function splitDriveFolderPath(folderPath) {
  return String(folderPath || "")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function escapeDriveQueryValue(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function findExistingDriveFile(folderId, fileName) {
  const drive = await driveUploader.getDriveApi();
  const response = await drive.files.list({
    q: [
      `name = '${escapeDriveQueryValue(fileName)}'`,
      `'${escapeDriveQueryValue(folderId)}' in parents`,
      "trashed = false"
    ].join(" and "),
    fields: "files(id, name, mimeType, webViewLink, webContentLink, parents, size)",
    pageSize: 10,
    includeItemsFromAllDrives: false,
    supportsAllDrives: false
  });
  return (response.data.files || [])[0] || null;
}

async function uploadMaterialFileToDrive(material, file, options = {}) {
  const localAbsolutePath = resolveRelativePath(file.local_path);
  if (!localAbsolutePath) {
    return {
      status: "failed",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: null,
      uploaded_at: null,
      error: "Material file missing.",
      reused_existing: false
    };
  }

  const folderSegments = [
    ...splitDriveFolderPath(materialConfig.driveFolderPath),
    material.subject_name || material.subject_id || "미상과목",
    material.material_key
  ];

  if (options.driveMode === "skip") {
    return {
      status: "skipped",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: [settings.google_drive?.root_folder_name, ...folderSegments].filter(Boolean).join("/"),
      uploaded_at: null,
      error: null,
      reused_existing: false
    };
  }

  if (options.driveMode === "dry-run") {
    const dryRun = await driveUploader.buildUploadDryRun({
      filePath: file.local_path,
      fileName: file.original_name,
      folderPath: folderSegments,
      rootFolderName: settings.google_drive?.root_folder_name
    });
    return {
      status: "dry-run",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: [dryRun.target_root_folder, ...dryRun.target_subfolders].filter(Boolean).join("/"),
      uploaded_at: null,
      error: null,
      reused_existing: false
    };
  }

  try {
    let parentFolderId = null;
    const rootFolderName = settings.google_drive?.root_folder_name || null;
    if (rootFolderName) {
      const rootFolder = await driveUploader.ensureFolder(rootFolderName, null);
      parentFolderId = rootFolder.id;
    }
    const ensuredPath = await driveUploader.ensureFolderPath(folderSegments, parentFolderId);
    const existing = ensuredPath.folderId ? await findExistingDriveFile(ensuredPath.folderId, file.original_name) : null;
    if (existing) {
      return {
        status: "uploaded",
        file_id: existing.id,
        url: existing.webViewLink || null,
        web_content_link: existing.webContentLink || null,
        folder_path: [rootFolderName, ...folderSegments].filter(Boolean).join("/"),
        uploaded_at: null,
        error: null,
        reused_existing: true
      };
    }
    const uploaded = await driveUploader.uploadFile({
      filePath: file.local_path,
      fileName: file.original_name,
      folderPath: folderSegments,
      rootFolderName
    });
    return {
      status: "uploaded",
      file_id: uploaded.file?.id || null,
      url: uploaded.file?.webViewLink || null,
      web_content_link: uploaded.file?.webContentLink || null,
      folder_path: [rootFolderName, ...folderSegments].filter(Boolean).join("/"),
      uploaded_at: new Date().toISOString(),
      error: null,
      reused_existing: false
    };
  } catch (error) {
    return {
      status: "failed",
      file_id: null,
      url: null,
      web_content_link: null,
      folder_path: [settings.google_drive?.root_folder_name, ...folderSegments].filter(Boolean).join("/"),
      uploaded_at: null,
      error: error.message,
      reused_existing: false
    };
  }
}

async function uploadMaterialFiles(material, options = {}) {
  const files = [];
  for (const file of material.files || []) {
    const next = { ...file };
    next.drive = await uploadMaterialFileToDrive(material, next, options);
    files.push(next);
  }
  return files;
}

async function writeLatestMaterialsSummary(summary) {
  await fs.mkdir(path.dirname(latestMaterialsSummaryPath), { recursive: true });
  await fs.writeFile(latestMaterialsSummaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
}

function buildMaterialsSummary(materials, materialsPageUrl = null) {
  return {
    updated_at: new Date().toISOString(),
    new_material_count: materials.length,
    indexed_count: materials.filter((material) => material.index?.status).length,
    drive_uploaded_count: materials.flatMap((material) => material.files || []).filter((file) => file.drive?.status === "uploaded").length,
    notion_page_url: materialsPageUrl,
    items: materials.map((material) => ({
      subject_name: material.subject_name,
      title: material.title,
      material_key: material.material_key,
      file_count: material.file_count || 0,
      summary: material.index?.summary || null,
      drive_url: (material.files || []).find((file) => file.drive?.url)?.drive?.url || null,
      notion_page_url: material.notion_page_url || null
    }))
  };
}

function buildMaterialsTelegramMessage(result = {}) {
  const lines = [
    `📚 강의자료 처리 ${result.newMaterialCount || 0}건`,
    `- 인덱싱: ${result.indexedCount || 0}건`,
    `- Drive 업로드: ${result.driveUploadedCount || 0}건`
  ];
  if (result.materialsPageUrl) {
    lines.push(`- Notion: ${result.materialsPageUrl}`);
  }
  for (const material of (result.collected || []).slice(0, materialConfig.telegramMaxItems)) {
    lines.push(`- [${material.subject_name}] ${material.title}`);
  }
  return lines.join("\n");
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function uploadMaterialsLibraryWithRetry(materials) {
  const maxRetries = Number(settings.retry?.max_retries || 3);
  const retryDelay = Number(settings.retry?.retry_delay_ms || 5000);
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await notionUploader.uploadMaterialsLibrary(materials);
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries) {
        break;
      }
      await delay(retryDelay * (attempt + 1));
    }
  }
  throw lastError;
}

async function processCollectedMaterials(materials, options = {}) {
  const processedCollected = [];
  for (const material of materials) {
    const alreadyProcessed = Boolean(material.index && material.processed_at);
    const nextMaterial = alreadyProcessed
      ? { ...material }
      : {
          ...material,
          material_key: material.material_key || materialIndexer.buildMaterialKey(material),
          processed_at: new Date().toISOString(),
          files: Array.isArray(material.files) ? material.files : []
        };

    if (!alreadyProcessed) {
      const indexed = await materialIndexer.indexMaterial(nextMaterial);
      nextMaterial.files = indexed.files;
      nextMaterial.file_count = indexed.file_count;
      nextMaterial.index = indexed.index;
      nextMaterial.indexed_complete = indexed.indexed_complete;
    }

    if (options.driveMode !== "skip") {
      nextMaterial.files = await uploadMaterialFiles(nextMaterial, { driveMode: options.driveMode });
    }
    processedCollected.push(nextMaterial);
  }
  return processedCollected;
}

async function runMaterialCollection(options = {}) {
  const weekNo = await stateManager.getCurrentWeek(options.weekNo);
  const dryRun = options.dryRun === true;
  const sendTelegram = options.sendTelegram !== false;
  const allowAutoLogin = options.allowAutoLogin !== false;
  const profileKey = options.profileKey || "playback";
  const owner = options.owner || profileKey;
  const notionWrite = parseBooleanOption(options.notionWrite, true);
  const historyWrite = parseBooleanOption(options.historyWrite, true);
  const ignoreHistory = parseBooleanOption(options.ignoreHistory, false);
  const requireFiles = parseBooleanOption(options.requireFiles, false);
  const driveMode = String(options.driveMode || (dryRun ? "dry-run" : "upload")).trim().toLowerCase() || (dryRun ? "dry-run" : "upload");
  const maxMaterials = parsePositiveInteger(options.maxMaterials, 0);
  const maxFiles = parsePositiveInteger(options.maxFiles, 0);
  const subjectTargets = resolveSubjectTargets(options.subjectId || null);
  const materialIdFilter = options.materialId ? String(options.materialId) : null;
  const cachePath = options.cachePath || null;
  const inputCachePath = options.inputCachePath || options.inputCache || null;
  const mode = options.mode || (parseBooleanOption(options.bulk, false) ? "bulk" : "weekly");
  const history = await loadMaterialsHistory();
  const historyMap = new Map();
  for (const material of history.processed_materials) {
    for (const alias of getMaterialHistoryAliases(material)) {
      historyMap.set(materialHistoryKey(material.subject_id, alias), material);
    }
  }

  if (dryRun && !inputCachePath) {
    const result = {
      ok: true,
      dryRun: true,
      weekNo,
      mode,
      newMaterialCount: 0,
      indexedCount: 0,
      driveUploadedCount: 0,
      materialsPageUrl: buildMaterialsPageUrl(settings.notion?.materials_page_id || null),
      collected: [],
      note: "Live materials scan skipped in dry-run mode without cached input.",
      cachePath: null,
      historyWritten: false,
      driveMode,
      notionWritten: false,
      telegramSent: false
    };
    await writeLatestMaterialsSummary(buildMaterialsSummary([], result.materialsPageUrl));
    return result;
  }

  let session = null;
  try {
    const processedCollected = [];
    const subjectStage = {
      target_count: inputCachePath ? 0 : subjectTargets.length,
      checked_count: 0,
      success_count: 0,
      fail_count: 0,
      skipped_count: 0
    };
    let materialsDashboard = {
      pageId: settings.notion?.materials_page_id || null,
      pageUrl: buildMaterialsPageUrl(settings.notion?.materials_page_id || null),
      added: 0,
      total: history.processed_materials.length,
      material_pages: []
    };

    if (inputCachePath) {
      const cachedPayload = await loadCachedMaterialPayload(inputCachePath);
      const cachedProcessed = await processCollectedMaterials(cachedPayload.materials, { driveMode });
      processedCollected.push(...cachedProcessed);
    } else {
      session = await ensureAuthenticatedSession({
        acceptDownloads: true,
        allowAutoLogin,
        profileKey,
        owner
      });
      for (const subject of subjectTargets) {
        let materials = [];
        let subjectSucceeded = false;
        try {
          materials = await collectNewMaterialsForSubject(session.page, subject, historyMap, {
            materialId: materialIdFilter,
            maxMaterials: maxMaterials > 0 ? Math.max(maxMaterials - processedCollected.length, 0) : 0,
            maxFiles,
            requireFiles,
            ignoreHistory
          });
          subjectSucceeded = true;
        } catch (error) {
          if (!isClosedPageError(error)) {
            await captureNavigationFailure(session.page, {
              stage: "subject_entry",
              subjectId: subject?.id,
              subjectName: subject?.name,
              error,
              attemptNo: null
            });
          } else {
            await saveCookies(session.context).catch(() => {});
            await session.context.close().catch(() => {});
            session = await ensureAuthenticatedSession({
              acceptDownloads: true,
              allowAutoLogin,
              profileKey,
              owner
            });
            try {
              materials = await collectNewMaterialsForSubject(session.page, subject, historyMap, {
                materialId: materialIdFilter,
                maxMaterials: maxMaterials > 0 ? Math.max(maxMaterials - processedCollected.length, 0) : 0,
                maxFiles,
                requireFiles,
                ignoreHistory
              });
              subjectSucceeded = true;
            } catch (retryError) {
              await captureNavigationFailure(session.page, {
                stage: "subject_entry",
                subjectId: subject?.id,
                subjectName: subject?.name,
                error: retryError,
                attemptNo: 1
              });
            }
          }
        }

        subjectStage.checked_count += 1;
        if (!subjectSucceeded) {
          subjectStage.fail_count += 1;
          subjectStage.skipped_count += 1;
          continue;
        }

        subjectStage.success_count += 1;
        for (const material of materials) {
          if (typeof material.notion_uploaded !== "boolean") {
            material.notion_uploaded = false;
          }
        }

        const preSyncMergedMaterials = mergeProcessedMaterials(history.processed_materials, [...processedCollected, ...materials]);

        if (historyWrite && materials.length) {
          history.processed_materials = preSyncMergedMaterials;
          history.last_sync = new Date().toISOString();
          await saveMaterialsHistory(history);
          historyMap.clear();
          for (const material of history.processed_materials) {
            for (const alias of getMaterialHistoryAliases(material)) {
              historyMap.set(materialHistoryKey(material.subject_id, alias), material);
            }
          }
        }

        const subjectProcessed = await processCollectedMaterials(materials, { driveMode });
        for (const material of subjectProcessed) {
          for (const file of material.files || []) {
            if (file.drive?.status === "failed") {
              await appendExternalSyncFailureLog({
                stage: "drive_upload",
                entity: "material_file",
                error: file.drive.error || "Drive upload failed",
                weekNo,
                subject_id: material.subject_id,
                subject_name: material.subject_name,
                material_key: material.material_key,
                material_title: material.title,
                file_name: file.original_name || file.saved_name || null
              }).catch(() => {});
            }
          }
        }
        processedCollected.push(...subjectProcessed);

        const mergedMaterials = mergeProcessedMaterials(history.processed_materials, processedCollected);

        if (notionWrite && subjectProcessed.length) {
          try {
            materialsDashboard = await uploadMaterialsLibraryWithRetry(subjectProcessed);
            const pageMap = new Map((materialsDashboard.material_pages || []).map((entry) => [entry.material_key, entry]));
            for (const material of subjectProcessed) {
              material.notion_uploaded = true;
              const page = pageMap.get(material.material_key);
              if (page) {
                material.notion_page_id = page.page_id;
                material.notion_page_url = page.page_url;
              }
            }
          } catch (error) {
            await appendExternalSyncFailureLog({
              stage: "notion_upload",
              entity: "materials_library",
              error: error.message,
              weekNo,
              subject_ids: [...new Set(subjectProcessed.map((material) => material.subject_id).filter(Boolean))],
              count: subjectProcessed.length
            }).catch(() => {});
          }
        }

        if (historyWrite && subjectProcessed.length) {
          history.processed_materials = mergedMaterials;
          history.last_sync = new Date().toISOString();
          await saveMaterialsHistory(history);
          historyMap.clear();
          for (const material of history.processed_materials) {
            for (const alias of getMaterialHistoryAliases(material)) {
              historyMap.set(materialHistoryKey(material.subject_id, alias), material);
            }
          }
        }

        await writeLatestMaterialsSummary(buildMaterialsSummary(processedCollected, materialsDashboard.pageUrl));

        if (maxMaterials > 0 && processedCollected.length >= maxMaterials) {
          break;
        }
      }
    }

    const savedCachePath = cachePath
      ? await saveCachedMaterialPayload(cachePath, processedCollected, {
          weekNo,
          mode,
          dryRun,
          driveMode,
          notionWrite,
          sendTelegram,
          historyWrite,
          source: inputCachePath ? "input-cache" : "live-collection"
        })
      : null;

    for (const material of processedCollected) {
      if (typeof material.notion_uploaded !== "boolean") {
        material.notion_uploaded = false;
      }
    }

    const allMaterials = mergeProcessedMaterials(history.processed_materials, processedCollected);
    if (historyWrite && inputCachePath) {
      history.processed_materials = allMaterials;
      history.last_sync = new Date().toISOString();
      await saveMaterialsHistory(history);
    }
    if (notionWrite && inputCachePath) {
      try {
        materialsDashboard = await uploadMaterialsLibraryWithRetry(allMaterials);
        const pageMap = new Map((materialsDashboard.material_pages || []).map((entry) => [entry.material_key, entry]));
        for (const material of processedCollected) {
          material.notion_uploaded = true;
          const page = pageMap.get(material.material_key);
          if (page) {
            material.notion_page_id = page.page_id;
            material.notion_page_url = page.page_url;
          }
        }
      } catch (error) {
        await appendExternalSyncFailureLog({
          stage: "notion_upload",
          entity: "materials_library_cache",
          error: error.message,
          weekNo,
          count: processedCollected.length,
          subject_ids: [...new Set(processedCollected.map((material) => material.subject_id).filter(Boolean))]
        }).catch(() => {});
      }
    }

    if (historyWrite && inputCachePath) {
      history.processed_materials = mergeProcessedMaterials(history.processed_materials, processedCollected);
      history.last_sync = new Date().toISOString();
      await saveMaterialsHistory(history);
    }

    const summary = buildMaterialsSummary(processedCollected, materialsDashboard.pageUrl);
    await writeLatestMaterialsSummary(summary);

    const result = {
      ok: true,
      weekNo,
      mode,
      newMaterialCount: processedCollected.length,
      indexedCount: processedCollected.filter((material) => material.index?.status).length,
      driveUploadedCount: processedCollected.flatMap((material) => material.files || []).filter((file) => file.drive?.status === "uploaded").length,
      materialsPageUrl: materialsDashboard.pageUrl,
      notionAddedCount: materialsDashboard.added || 0,
      collected: processedCollected,
      cachePath: savedCachePath,
      historyWritten: historyWrite,
      subjectStats: subjectStage,
      driveMode,
      notionWritten: notionWrite,
      telegramSent: false
    };

    if (sendTelegram && processedCollected.length) {
      await telegram.send(buildMaterialsTelegramMessage(result), { dryRun });
      result.telegramSent = true;
    }

    return result;
  } finally {
    await saveCookies(session?.context).catch(() => {});
    await session?.context?.close().catch(() => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runMaterialCollection({
    weekNo: args.week,
    dryRun: parseBooleanOption(args["dry-run"], false),
    sendTelegram: parseBooleanOption(args["send-telegram"], true),
    allowAutoLogin: parseBooleanOption(args["allow-auto-login"], true),
    notionWrite: parseBooleanOption(args["notion-write"], true),
    historyWrite: parseBooleanOption(args["history-write"], true),
    ignoreHistory: parseBooleanOption(args["ignore-history"], false),
    requireFiles: parseBooleanOption(args["require-files"], false),
    driveMode: args["drive-mode"] || undefined,
    subjectId: args.subject || args["subject-id"] || null,
    materialId: args["material-id"] || null,
    maxMaterials: parsePositiveInteger(args["max-materials"], 0),
    maxFiles: parsePositiveInteger(args["max-files"], 0),
    cachePath: args["cache-path"] || null,
    inputCachePath: args["input-cache"] || null,
    mode: args.mode || undefined,
    bulk: parseBooleanOption(args.bulk, false)
  });
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  loadMaterialsHistory,
  runMaterialCollection,
  saveMaterialsHistory,
  collectMaterialSummaries,
  collectNewMaterialsForSubject
};
