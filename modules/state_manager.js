const fs = require("fs/promises");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
const settingsPath = path.join(projectRoot, "config", "settings.json");
const statePath = path.join(projectRoot, "data", "state.json");

function loadSettings() {
  try {
    delete require.cache[require.resolve(settingsPath)];
    return require(settingsPath);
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
    updated_at: new Date().toISOString()
  };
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
    updated_at: value.updated_at || new Date().toISOString()
  };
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
  const normalized = normalizeState(nextState);
  await ensureParentDir(statePath);
  await fs.writeFile(statePath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  return normalized;
}

async function update(patch) {
  const current = await load();
  return save({
    ...current,
    ...patch,
    updated_at: new Date().toISOString()
  });
}

async function addCompleted(entry) {
  const current = await load();
  return save({
    ...current,
    completed: [
      ...current.completed,
      {
        ...entry,
        completed_at: entry?.completed_at || new Date().toISOString()
      }
    ]
  });
}

async function reset() {
  return save(createDefaultState());
}

function getStatePath() {
  return statePath;
}

module.exports = {
  addCompleted,
  createDefaultState,
  getStatePath,
  load,
  reset,
  save,
  update
};
