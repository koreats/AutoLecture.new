const path = require("node:path");
const fs = require("node:fs/promises");

const profileManager = require(path.join(__dirname, "..", "..", "modules", "profile_manager.js"));
const { sendJSON } = require(path.join(__dirname, "helpers.js"));

const materialsCache = {
  history: { filePath: null, mtimeMs: null, items: null, loadingPromise: null },
  summary: { filePath: null, mtimeMs: null, payload: null, loadingPromise: null }
};

async function readCachedJson(cacheSlot, filePath, itemKey = null) {
  let stats;
  let resolvedPath = filePath;
  try {
    resolvedPath = await fs.realpath(filePath).catch(() => filePath);
    stats = await fs.stat(resolvedPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      if (itemKey) {
        cacheSlot.items = [];
      } else {
        cacheSlot.payload = null;
      }
      cacheSlot.mtimeMs = null;
      cacheSlot.filePath = filePath;
      cacheSlot.resolvedPath = resolvedPath;
      cacheSlot.size = null;
      return itemKey ? [] : null;
    }
    throw error;
  }

  if (cacheSlot.filePath === filePath && cacheSlot.resolvedPath === resolvedPath && cacheSlot.mtimeMs === stats.mtimeMs && cacheSlot.size === stats.size) {
    return itemKey ? cacheSlot.items : cacheSlot.payload;
  }

  if ((itemKey ? cacheSlot.items : cacheSlot.payload) == null && cacheSlot.loadingPromise) {
    const error = new Error("resource is still loading");
    error.statusCode = 503;
    error.code = "RESOURCE_LOADING";
    throw error;
  }

  cacheSlot.loadingPromise = (async () => JSON.parse(await fs.readFile(resolvedPath, "utf8")))();
  let payload;
  try {
    payload = await cacheSlot.loadingPromise;
  } finally {
    cacheSlot.loadingPromise = null;
  }
  cacheSlot.filePath = filePath;
  cacheSlot.resolvedPath = resolvedPath;
  cacheSlot.mtimeMs = stats.mtimeMs;
  cacheSlot.size = stats.size;
  if (itemKey) {
    cacheSlot.items = Array.isArray(payload?.[itemKey]) ? payload[itemKey] : Array.isArray(payload) ? payload : [];
    return cacheSlot.items;
  }
  cacheSlot.payload = payload;
  return payload;
}

async function loadMaterials() {
  const filePath = profileManager.resolveSettingsPath("data/materials_history.json");
  return readCachedJson(materialsCache.history, filePath, "processed_materials");
}

async function loadMaterialSummary() {
  const filePath = profileManager.resolveSettingsPath("data/reports/latest_materials_summary.json");
  return readCachedJson(materialsCache.summary, filePath, null);
}

function detectMaterialType(file = {}) {
  const extension = String(file.file_extension || path.extname(file.original_name || file.saved_name || "")).replace(/^\./, "").toLowerCase();
  return extension || "etc";
}

function detectStatus(file = {}) {
  if (file.extraction?.status === "extracted") {
    return "extracted";
  }
  if (file.download?.status === "downloaded") {
    return "downloaded";
  }
  return "pending";
}

function detectWeek(material = {}) {
  const source = `${material.title || ""} ${material.content || ""}`;
  const match = source.match(/(\d+)주차/);
  return match ? Number(match[1]) : null;
}

function flattenMaterials(materials) {
  return materials.flatMap((material) => {
    const files = Array.isArray(material.files) ? material.files : [];
    return files.map((file) => ({
      subject_name: material.subject_name || material.subject_id || "미상",
      subject_id: material.subject_id || null,
      filename: file.original_name || file.saved_name || material.title,
      type: detectMaterialType(file),
      size_bytes: file.size_bytes || 0,
      downloaded: file.download?.status === "downloaded",
      extracted: file.extraction?.status === "extracted",
      week: detectWeek(material),
      download_date: file.download?.downloaded_at || material.date || null,
      status: detectStatus(file)
    }));
  });
}

module.exports = function registerMaterialRoutes(router) {
  router.get("/api/materials/summary", async (_req, res) => {
    sendJSON(res, await loadMaterialSummary());
  });

  router.get("/api/materials", async (req, res) => {
    const materials = await loadMaterials();
    const subjectFilter = String(req.query.subject || "").trim();
    const statusFilter = String(req.query.status || "").trim().toLowerCase();
    const typeFilter = String(req.query.type || "").trim().toLowerCase();

    const filtered = flattenMaterials(materials)
      .filter((material) => !subjectFilter || material.subject_name === subjectFilter || material.subject_id === subjectFilter)
      .filter((material) => !statusFilter || material.status === statusFilter)
      .filter((material) => !typeFilter || material.type === typeFilter);

    const grouped = new Map();
    for (const material of filtered) {
      if (!grouped.has(material.subject_name)) {
        grouped.set(material.subject_name, []);
      }
      grouped.get(material.subject_name).push(material);
    }

    const subjects = [...grouped.entries()].map(([name, subjectMaterials]) => ({
      name,
      materials: subjectMaterials,
      total_count: subjectMaterials.length,
      downloaded_count: subjectMaterials.filter((material) => material.downloaded).length,
      extracted_count: subjectMaterials.filter((material) => material.extracted).length
    }));

    sendJSON(res, {
      subjects,
      overall: {
        total: filtered.length,
        downloaded: filtered.filter((material) => material.downloaded).length,
        extracted: filtered.filter((material) => material.extracted).length
      }
    });
  });
};
