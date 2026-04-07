const fs = require("fs");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
const targets = [
  path.join(projectRoot, "config", "settings.json"),
  path.join(projectRoot, "config", "selectors.json"),
  path.join(projectRoot, "config", "google_credentials.json")
];

for (const target of targets) {
  if (!fs.existsSync(target)) {
    throw new Error(`Missing required file: ${target}`);
  }
}

for (const target of targets.slice(0, 2)) {
  JSON.parse(fs.readFileSync(target, "utf8"));
}

const settings = JSON.parse(fs.readFileSync(path.join(projectRoot, "config", "settings.json"), "utf8"));

if (settings.google_drive) {
  if (!settings.google_drive.credentials_path || !settings.google_drive.token_path) {
    throw new Error("google_drive.credentials_path and google_drive.token_path are required when google_drive is configured");
  }
}

console.log("Config validation passed.");
