#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const profileManager = require(path.join(__dirname, "..", "modules", "profile_manager.js"));
const configLoader = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const driftChecker = require(path.join(__dirname, "..", "modules", "drift_checker.js"));

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (const rawArg of argv) {
    if (!rawArg.startsWith("--")) {
      positional.push(rawArg);
      continue;
    }
    const normalized = rawArg.slice(2);
    if (normalized.startsWith("no-")) {
      options[normalized.slice(3)] = "false";
      continue;
    }
    const [key, value = "true"] = normalized.split("=");
    options[key] = value;
  }
  return { positional, options };
}

function parseBoolean(value, defaultValue = false) {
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

function normalizeProfileId(value) {
  return String(value || "").trim();
}

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function summarizeIdentity(profileId) {
  const identityPath = profileManager.getIdentityPath(profileId);
  if (!fs.existsSync(identityPath)) {
    return "identity: missing";
  }
  const identity = readJson(identityPath);
  const studentId = identity.auth?.student_id || "missing";
  const studentName = identity.report?.defaults?.student_name || identity.auth?.name || "unknown";
  return `identity: ${studentId} / ${studentName}`;
}

function summarizeIntegrations(profileId) {
  const integrationsPath = profileManager.getIntegrationsPath(profileId);
  if (!fs.existsSync(integrationsPath)) {
    return "integrations: missing";
  }
  const integrations = readJson(integrationsPath);
  return [
    `telegram ${integrations.telegram?.bot_token ? "✓" : "✗"}`,
    `notion ${integrations.notion?.integration_token ? "✓" : "✗"}`,
    `calendar ${integrations.google_calendar?.calendar_id ? "✓" : "✗"}`
  ].join(" ");
}

function summarizeDetected(profileId) {
  const discovered = profileManager.loadDiscovered(profileId);
  return discovered?.detected_at || "never";
}

function listCommand() {
  const profiles = profileManager.listProfiles();
  const activeProfile = profileManager.getActiveProfile();
  console.log("Profiles:");
  for (const profileId of profiles) {
    const marker = profileId === activeProfile.active_profile_id ? "*" : " ";
    console.log(`${marker} ${profileId}${profileId === activeProfile.active_profile_id ? " (active)" : ""}`);
    console.log(summarizeIdentity(profileId));
    console.log(`integrations: ${summarizeIntegrations(profileId)}`);
    console.log(`data_layout: ${activeProfile.data_layout}`);
    console.log(`last_detected: ${summarizeDetected(profileId)}`);
  }
}

async function createCommand(profileId, options) {
  const normalizedProfileId = normalizeProfileId(profileId);
  if (!normalizedProfileId) {
    throw new Error("profile_id is required");
  }
  if (profileManager.profileExists(normalizedProfileId)) {
    throw new Error(`profile already exists: ${normalizedProfileId}`);
  }

  const nonInteractive = parseBoolean(options["non-interactive"], false);
  const studentId = options["student-id"] || (nonInteractive ? "" : await prompt("학번: "));
  const birthDate = options["birth-date"] || (nonInteractive ? "" : await prompt("생년월일 (8자리): "));
  const name = options.name || (nonInteractive ? "" : await prompt("이름: "));
  if (!studentId || !birthDate || !name) {
    throw new Error("student-id, birth-date, and name are required");
  }

  const sharedIdentity = readJson(path.join(__dirname, "..", "config", "identity.json"));
  const sharedIntegrations = readJson(path.join(__dirname, "..", "config", "integrations.json"));

  const identityPayload = {
    ...sharedIdentity,
    auth: {
      ...(sharedIdentity.auth || {}),
      student_id: studentId,
      birth_date: birthDate
    },
    report: {
      ...(sharedIdentity.report || {}),
      defaults: {
        ...((sharedIdentity.report || {}).defaults || {}),
        student_name: name
      }
    }
  };

  const profileDir = profileManager.createProfileFiles(normalizedProfileId, {
    identity: identityPayload,
    integrations: sharedIntegrations,
    preferences: {}
  });

  console.log(`Created: ${profileDir}`);
  console.log("- identity.json (auth + subjects 기본값)");
  console.log("- integrations.json (공유 기본값 복사)");
  console.log("- preferences.json (빈 파일)");

  const shouldActivate = parseBoolean(options.activate, false)
    || (!nonInteractive && parseBoolean(await prompt("Activate now? [y/N]: "), false));
  if (shouldActivate) {
    const previous = profileManager.getActiveProfileId();
    profileManager.setActiveProfile(normalizedProfileId);
    configLoader.reload();
    console.log(`Switched active profile: ${previous} → ${normalizedProfileId}`);
  }
}

function switchCommand(profileId) {
  const normalizedProfileId = normalizeProfileId(profileId);
  if (!profileManager.profileExists(normalizedProfileId)) {
    throw new Error(`profile not found: ${normalizedProfileId}`);
  }
  const previous = profileManager.getActiveProfileId();
  profileManager.setActiveProfile(normalizedProfileId);
  configLoader.reload();
  console.log(`Switched active profile: ${previous} → ${normalizedProfileId}`);
}

function validateCommand(profileId) {
  const normalizedProfileId = normalizeProfileId(profileId) || profileManager.getActiveProfileId();
  console.log(`Validating profile: ${normalizedProfileId}`);
  const results = profileManager.validateProfileFiles(normalizedProfileId);
  let failed = false;
  for (const result of results) {
    if (result.ok) {
      console.log(`✓ ${result.label}`);
    } else {
      failed = true;
      console.log(`✗ ${result.label}${result.detail ? ` (${result.detail})` : ""}`);
    }
  }
  if (failed) {
    throw new Error("Validation failed.");
  }
  console.log("Validation passed.");
}

function detectCommand(profileId) {
  const normalizedProfileId = normalizeProfileId(profileId) || profileManager.getActiveProfileId();
  console.log(`Profile: ${normalizedProfileId}`);
  const discovered = profileManager.loadDiscovered(normalizedProfileId);
  if (!discovered) {
    console.log("No detection data. Run orchestrator to detect.");
    return;
  }
  const profileConfig = profileManager.getProfileConfig(normalizedProfileId);
  const drift = driftChecker.checkDrift(discovered, { ...profileConfig, discovered });
  console.log(`Last detected: ${discovered.detected_at || "unknown"}`);
  console.log(`User: ${discovered.user?.studentId || "?"} / ${discovered.user?.name || "?"} / ${discovered.user?.department || "?"} / ${discovered.user?.grade || "?"}`);
  console.log(`Term: ${discovered.term?.termKey || "unknown"}`);
  console.log(`Week: ${discovered.week?.weekNo || "unknown"}`);
  console.log(`Subjects: ${Array.isArray(discovered.subjects) ? discovered.subjects.length : 0} items`);
  if (!drift.hasDrift) {
    console.log("Drift: none");
    return;
  }
  console.log("Drift:");
  for (const entry of drift.drifts) {
    console.log(`- ${entry.field}: ${entry.action}`);
  }
}

async function deleteCommand(profileId, options) {
  const normalizedProfileId = normalizeProfileId(profileId);
  if (!normalizedProfileId) {
    throw new Error("profile_id is required");
  }
  if (!parseBoolean(options.force, false)) {
    const confirmed = await prompt(`Delete profile ${normalizedProfileId}? [y/N]: `);
    if (!parseBoolean(confirmed, false)) {
      console.log("Cancelled.");
      return;
    }
  }
  profileManager.deleteProfileFiles(normalizedProfileId);
  console.log(`Deleted profile: ${normalizedProfileId}`);
}

function migrateCommand() {
  const bindings = profileManager.inspectDefaultProfileBindings();
  if (!bindings.identity.isSymlink && !bindings.integrations.isSymlink) {
    console.log("Already migrated.");
    return;
  }
  const result = profileManager.migrateDefaultProfileToLocalFiles();
  configLoader.reload();
  console.log("Migrated default profile.");
  console.log(`identity.json: ${result.migratedIdentity ? "copied" : "already local"}`);
  console.log(`integrations.json: ${result.migratedIntegrations ? "copied" : "already local"}`);
}

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const [command, profileId] = positional;
  switch (command) {
    case "list":
      listCommand();
      return;
    case "create":
      await createCommand(profileId, options);
      return;
    case "switch":
      switchCommand(profileId);
      return;
    case "validate":
      validateCommand(profileId);
      return;
    case "detect":
      detectCommand(profileId);
      return;
    case "delete":
      await deleteCommand(profileId, options);
      return;
    case "migrate":
      migrateCommand();
      return;
    default:
      throw new Error("Usage: node scripts/profile_cli.js <list|create|switch|validate|detect|delete|migrate> [profile_id] [--options]");
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  main
};
