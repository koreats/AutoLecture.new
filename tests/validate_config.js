const fs = require("fs");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
const requiredTargets = [
  path.join(projectRoot, "config", "settings.json"),
  path.join(projectRoot, "config", "active_profile.json"),
  path.join(projectRoot, "config", "selectors.json"),
  path.join(projectRoot, "config", "google_credentials.json")
];
const splitTargets = [
  path.join(projectRoot, "config", "site.json"),
  path.join(projectRoot, "config", "identity.json"),
  path.join(projectRoot, "config", "integrations.json")
];
const jsonTargets = [
  path.join(projectRoot, "config", "settings.json"),
  path.join(projectRoot, "config", "active_profile.json"),
  path.join(projectRoot, "config", "selectors.json"),
  ...splitTargets
];

for (const target of [...requiredTargets, ...splitTargets]) {
  if (!fs.existsSync(target)) {
    throw new Error(`Missing required file: ${target}`);
  }
}

for (const target of jsonTargets) {
  JSON.parse(fs.readFileSync(target, "utf8"));
}

const settings = require(path.join(projectRoot, "modules", "config_loader.js")).reload();

if (settings.google_drive) {
  if (!settings.google_drive.credentials_path || !settings.google_drive.token_path) {
    throw new Error("google_drive.credentials_path and google_drive.token_path are required when google_drive is configured");
  }
}

console.log("Config validation passed.");
