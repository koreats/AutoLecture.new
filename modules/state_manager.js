const fs = require("fs/promises");
const path = require("path");
const config = require(path.join(__dirname, "config_loader.js"));
const { resolveDataFile } = require(path.join(__dirname, "profile_manager.js"));

const statePath = resolveDataFile("state.json");
let mutationChain = Promise.resolve();

function loadSettings() {
  try {
    return config.reload();
  } catch (error) {
    return {};
  }
}

function createDefaultState() {
  const settings = loadSettings();
  return {
    status: "idle",
    current_subject: null,
    current_week: settings.course?.current_week ?? null,
    current_lecture: null,
    completed: [],
    last_error: null,
    updated_at: new Date().toISOString(),
    lanes: null
  };
}

function resolveWeekNumber(...candidates) {
  for (const candidate of candidates) {
    const numeric = Number(candidate);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric;
    }
  }
  return null;
}

async function ensureParentDir(filePath) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

function normalizeState(value = {}) {
  const defaultState = createDefaultState();
  return {
    ...defaultState,
    ...value,
    completed: Array.isArray(value.completed) ? value.completed : defaultState.completed,
    lanes: value.lanes && typeof value.lanes === "object" && !Array.isArray(value.lanes)
      ? value.lanes
      : null,
    updated_at: value.updated_at || new Date().toISOString()
  };
}

function enqueueMutation(work) {
  const next = mutationChain.then(work, work);
  mutationChain = next.catch(() => {});
  return next;
}

async function writeState(nextState) {
  const normalized = normalizeState(nextState);
  await ensureParentDir(statePath);
  await fs.writeFile(statePath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  return normalized;
}

async function load() {
  try {
    const raw = await fs.readFile(statePath, "utf8");
    return normalizeState(JSON.parse(raw));
  } catch (error) {
    if (error.code === "ENOENT") {
      return createDefaultState();
    }
    throw error;
  }
}

async function save(nextState) {
  return enqueueMutation(() => writeState(nextState));
}

async function update(patch) {
  return enqueueMutation(async () => {
    const current = await load();
    return writeState({
      ...current,
      ...patch,
      updated_at: new Date().toISOString()
    });
  });
}

async function addCompleted(entry) {
  return enqueueMutation(async () => {
    const current = await load();
    return writeState({
      ...current,
      completed: [
        ...current.completed,
        {
          ...entry,
          completed_at: entry?.completed_at || new Date().toISOString()
        }
      ]
    });
  });
}

async function updateLane(laneKey, patch) {
  return enqueueMutation(async () => {
    const current = await load();
    const lanes = current.lanes && typeof current.lanes === "object" && !Array.isArray(current.lanes)
      ? { ...current.lanes }
      : {};

    lanes[laneKey] = {
      ...(lanes[laneKey] || {}),
      ...patch,
      updated_at: new Date().toISOString()
    };

    const legacyPatch = {};
    if (laneKey === "playback" && Object.prototype.hasOwnProperty.call(patch, "current_subject")) {
      legacyPatch.current_subject = patch.current_subject;
    }
    if (laneKey === "playback" && Object.prototype.hasOwnProperty.call(patch, "current_lecture")) {
      legacyPatch.current_lecture = patch.current_lecture;
    }
    if (patch.status === "failed" && patch.error) {
      legacyPatch.last_error = `${laneKey}: ${patch.error}`;
    }

    return writeState({
      ...current,
      ...legacyPatch,
      lanes,
      updated_at: new Date().toISOString()
    });
  });
}

async function reset() {
  return enqueueMutation(() => writeState(createDefaultState()));
}

async function getCurrentWeek(preferredWeek = null) {
  const current = await load();
  const settings = loadSettings();
  return resolveWeekNumber(preferredWeek, current.current_week, settings.course?.current_week);
}

function getStatePath() {
  return statePath;
}

module.exports = {
  addCompleted,
  createDefaultState,
  getCurrentWeek,
  getStatePath,
  load,
  reset,
  resolveWeekNumber,
  save,
  update,
  updateLane
};
