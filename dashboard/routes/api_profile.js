const fs = require("node:fs");
const path = require("node:path");

const profileManager = require(path.join(__dirname, "..", "..", "modules", "profile_manager.js"));
const configLoader = require(path.join(__dirname, "..", "..", "modules", "config_loader.js"));
const driftChecker = require(path.join(__dirname, "..", "..", "modules", "drift_checker.js"));
const { sendJSON, sendError } = require(path.join(__dirname, "helpers.js"));

const projectRoot = path.join(__dirname, "..", "..");
const sharedIdentityPath = path.join(projectRoot, "config", "identity.json");
const sharedIntegrationsPath = path.join(projectRoot, "config", "integrations.json");

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function maskBirthDate(value) {
  if (!value) {
    return null;
  }
  return `${String(value).slice(0, 4)}****`;
}

function buildValidationSummary(results = []) {
  const errors = results
    .filter((entry) => !entry.ok)
    .map((entry) => entry.detail ? `${entry.label} (${entry.detail})` : entry.label);
  return {
    valid: errors.length === 0,
    errors
  };
}

function buildDriftSummary(profileId = profileManager.getActiveProfileId()) {
  const discovered = profileManager.loadDiscovered(profileId);
  if (!discovered) {
    return {
      has_drift: false,
      drift_count: 0,
      requires_review_count: 0,
      info_only_count: 0,
      last_detected_at: null,
      drifts: []
    };
  }

  const profileConfig = profileManager.getProfileConfig(profileId);
  const drift = driftChecker.checkDrift(discovered, { ...profileConfig, discovered });
  return {
    has_drift: drift.hasDrift,
    drift_count: drift.drifts.length,
    requires_review_count: drift.drifts.filter((entry) => entry.action === "requires_review").length,
    info_only_count: drift.drifts.filter((entry) => entry.action === "info_only").length,
    last_detected_at: discovered.detected_at || null,
    drifts: drift.drifts.map((entry) => ({
      field: entry.field,
      severity: entry.severity,
      action: entry.action,
      message: `${entry.field} 변경 감지`
    }))
  };
}

function buildIntegrationSummary(config) {
  return {
    telegram: Boolean(config.telegram?.bot_token),
    notion: Boolean(config.notion?.integration_token),
    google_calendar: Boolean(config.google_calendar?.calendar_id),
    google_drive: Boolean(config.google_drive?.credentials_path && config.google_drive?.token_path),
    whisper: Boolean(config.whisper?.model)
  };
}

function buildProfileListItem(profileId, activeProfileId) {
  const config = profileManager.getProfileConfig(profileId);
  return {
    id: profileId,
    is_active: profileId === activeProfileId,
    is_default: profileManager.isDefaultProfile(profileId),
    student_id: config.auth?.student_id || null,
    name: config.report?.defaults?.student_name || config.auth?.name || null
  };
}

function buildActiveProfilePayload(profileId = profileManager.getActiveProfileId()) {
  const activeProfile = profileManager.getActiveProfile();
  const config = profileManager.getProfileConfig(profileId);
  const discovered = profileManager.loadDiscovered(profileId) || null;
  const validation = buildValidationSummary(profileManager.validateProfileFiles(profileId));

  return {
    active_profile_id: profileId,
    data_layout: activeProfile.data_layout,
    identity: {
      student_id: config.auth?.student_id || null,
      name: config.report?.defaults?.student_name || config.auth?.name || null,
      birth_date_masked: maskBirthDate(config.auth?.birth_date),
      subjects_count: Array.isArray(config.subjects) ? config.subjects.length : 0
    },
    integrations: buildIntegrationSummary(config),
    discovered,
    validation
  };
}

function createProfilePayload(body) {
  const sharedIdentity = readJson(sharedIdentityPath);
  const sharedIntegrations = readJson(sharedIntegrationsPath);

  return {
    identity: {
      ...sharedIdentity,
      auth: {
        ...(sharedIdentity.auth || {}),
        student_id: body.student_id,
        birth_date: body.birth_date
      },
      report: {
        ...(sharedIdentity.report || {}),
        defaults: {
          ...((sharedIdentity.report || {}).defaults || {}),
          student_name: body.name
        }
      }
    },
    integrations: sharedIntegrations,
    preferences: {}
  };
}

module.exports = function registerProfileRoutes(router) {
  router.get("/api/profile/list", (_req, res) => {
    configLoader.reload();
    const activeProfileId = profileManager.getActiveProfileId();
    sendJSON(res, {
      profiles: profileManager.listProfiles().map((profileId) => buildProfileListItem(profileId, activeProfileId))
    });
  });

  router.get("/api/profile/:id/validate", (req, res) => {
    configLoader.reload();
    if (!profileManager.profileExists(req.params.id)) {
      sendError(res, `profile not found: ${req.params.id}`, 404, undefined, "PROFILE_NOT_FOUND");
      return;
    }
    sendJSON(res, buildValidationSummary(profileManager.validateProfileFiles(req.params.id)));
  });

  router.get("/api/profile/:id/drift", (req, res) => {
    configLoader.reload();
    if (!profileManager.profileExists(req.params.id)) {
      sendError(res, `profile not found: ${req.params.id}`, 404, undefined, "PROFILE_NOT_FOUND");
      return;
    }
    const discovered = profileManager.loadDiscovered(req.params.id);
    const profileConfig = profileManager.getProfileConfig(req.params.id);
    sendJSON(res, {
      discovered,
      drift: discovered ? driftChecker.checkDrift(discovered, { ...profileConfig, discovered }) : { hasDrift: false, drifts: [] }
    });
  });

  router.get("/api/profile", (_req, res) => {
    configLoader.reload();
    sendJSON(res, buildActiveProfilePayload());
  });

  router.get("/api/drift/summary", (_req, res) => {
    configLoader.reload();
    sendJSON(res, buildDriftSummary());
  });

  router.post("/api/drift/apply", async (_req, res) => {
    configLoader.reload();
    const activeProfileId = profileManager.getActiveProfileId();
    const discovered = profileManager.loadDiscovered(activeProfileId);
    if (!discovered) {
      sendError(res, "no discovered data available", 400, undefined, "DISCOVERED_DATA_MISSING");
      return;
    }
    const profileConfig = profileManager.getProfileConfig(activeProfileId);
    const applied = driftChecker.applyAutoUpdates(discovered, { ...profileConfig, discovered });
    await profileManager.saveDiscovered(activeProfileId, applied.updatedProfile);
    sendJSON(res, {
      changed_fields: applied.changedFields,
      updated: applied.changedFields.length > 0
    });
  });

  router.post("/api/profile", (req, res) => {
    configLoader.reload();
    const profileId = String(req.body?.profile_id || "").trim();
    const studentId = String(req.body?.student_id || "").trim();
    const birthDate = String(req.body?.birth_date || "").trim();
    const name = String(req.body?.name || "").trim();
    const activate = Boolean(req.body?.activate);

    if (!profileId || !studentId || !birthDate || !name) {
      sendError(res, "profile_id, student_id, birth_date, and name are required", 400, undefined, "PROFILE_CREATE_INVALID");
      return;
    }
    if (profileManager.profileExists(profileId)) {
      sendError(res, `profile already exists: ${profileId}`, 409, undefined, "PROFILE_EXISTS");
      return;
    }

    profileManager.createProfileFiles(profileId, createProfilePayload({ student_id: studentId, birth_date: birthDate, name }));
    if (activate) {
      profileManager.setActiveProfile(profileId);
    }
    configLoader.reload();

    sendJSON(res, {
      created: true,
      profile: buildProfileListItem(profileId, profileManager.getActiveProfileId()),
      active_profile_id: profileManager.getActiveProfileId()
    }, 201);
  });

  router.put("/api/profile/:id/activate", (req, res) => {
    configLoader.reload();
    if (!profileManager.profileExists(req.params.id)) {
      sendError(res, `profile not found: ${req.params.id}`, 404, undefined, "PROFILE_NOT_FOUND");
      return;
    }
    profileManager.setActiveProfile(req.params.id, req.body?.data_layout);
    configLoader.reload();
    sendJSON(res, {
      activated: true,
      profile: buildActiveProfilePayload(req.params.id)
    });
  });

  router.delete("/api/profile/:id", (req, res) => {
    configLoader.reload();
    if (!profileManager.profileExists(req.params.id)) {
      sendError(res, `profile not found: ${req.params.id}`, 404, undefined, "PROFILE_NOT_FOUND");
      return;
    }
    if (profileManager.isDefaultProfile(req.params.id)) {
      sendError(res, "default profile cannot be deleted", 403, undefined, "DEFAULT_PROFILE_DELETE_FORBIDDEN");
      return;
    }
    if (profileManager.isActiveProfile(req.params.id)) {
      sendError(res, "active profile cannot be deleted; switch first", 403, undefined, "ACTIVE_PROFILE_DELETE_FORBIDDEN");
      return;
    }
    profileManager.deleteProfileFiles(req.params.id);
    configLoader.reload();
    sendJSON(res, {
      deleted: true,
      profile_id: req.params.id
    });
  });
};

module.exports.buildDriftSummary = buildDriftSummary;
