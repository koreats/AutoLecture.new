const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { exec } = require("node:child_process");

const router = require(path.join(__dirname, "routes", "router.js"));
const { sendError } = require(path.join(__dirname, "routes", "helpers.js"));
const profileManager = require(path.join(__dirname, "..", "modules", "profile_manager.js"));
const { buildSummary } = require(path.join(__dirname, "routes", "api_state.js"));

const HOST = "127.0.0.1";
const DEFAULT_PORT = 3847;
const PUBLIC_DIR = path.join(__dirname, "public");
const SHUTDOWN_TIMEOUT_MS = 5000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

function getPort() {
  const candidate = Number(process.env.AUTOLECTURE_PORT || DEFAULT_PORT);
  return Number.isInteger(candidate) && candidate >= 0 ? candidate : DEFAULT_PORT;
}

function getMimeType(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function resolvePublicPath(requestPath) {
  const pathname = decodeURIComponent((requestPath || "/").split("?")[0]);
  const normalizedPath = pathname === "/" ? "/index.html" : pathname;
  const candidatePath = path.resolve(PUBLIC_DIR, `.${normalizedPath}`);
  if (!candidatePath.startsWith(`${PUBLIC_DIR}${path.sep}`) && candidatePath !== path.join(PUBLIC_DIR, "index.html")) {
    return null;
  }
  return candidatePath;
}

async function serveStatic(req, res) {
  const targetPath = resolvePublicPath(req.url);
  if (!targetPath) {
    sendError(res, "Not Found", 404);
    return;
  }

  try {
    const stats = await fs.stat(targetPath);
    if (!stats.isFile()) {
      throw Object.assign(new Error("Not Found"), { code: "ENOENT" });
    }
    const body = await fs.readFile(targetPath);
    res.writeHead(200, {
      "Content-Type": getMimeType(targetPath),
      "Content-Length": body.byteLength
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(body);
  } catch (error) {
    const status = error.code === "ENOENT" ? 404 : 500;
    sendError(res, status === 404 ? "Not Found" : "Failed to serve static asset", status, undefined, status === 404 ? "STATIC_NOT_FOUND" : "STATIC_READ_FAILED");
  }
}

function createServer() {
  const sockets = new Set();
  let shuttingDown = false;
  let activeRequests = 0;

  const server = http.createServer(async (req, res) => {
    activeRequests += 1;
    res.on("finish", () => {
      activeRequests = Math.max(0, activeRequests - 1);
    });

    try {
      if (shuttingDown) {
        sendError(res, "Server is shutting down", 503, undefined, "SERVER_DRAINING");
        return;
      }

      if ((req.url || "/").startsWith("/api/")) {
        await router.handle(req, res);
        return;
      }

      if (!["GET", "HEAD"].includes(req.method || "GET")) {
        sendError(res, "Method Not Allowed", 405, undefined, "METHOD_NOT_ALLOWED");
        return;
      }

      await serveStatic(req, res);
    } catch (error) {
      sendError(res, error.message || "Internal Server Error", 500, undefined, error.code || "INTERNAL_ERROR");
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  server.beginShutdown = async () => {
    shuttingDown = true;
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  };

  server.forceClose = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
  };

  server.getShutdownState = () => ({ shuttingDown, activeRequests });
  return server;
}

function startServer(options = {}) {
  const server = createServer();
  const port = options.port ?? getPort();
  const host = options.host ?? HOST;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

function shouldOpenBrowser() {
  if (process.argv.includes("--no-open")) {
    return false;
  }
  return true;
}

function maybeOpenBrowser(url) {
  if (!shouldOpenBrowser()) {
    return;
  }
  exec(`open ${url}`, () => {});
}

async function printStartupSummary() {
  const activeProfileId = profileManager.getActiveProfileId();
  const profileConfig = profileManager.getProfileConfig(activeProfileId);
  const summary = await buildSummary();
  const totalExpected = summary.subjects_progress.reduce((sum, subject) => sum + subject.total, 0);
  const percent = totalExpected > 0 ? ((summary.total_completed / totalExpected) * 100).toFixed(1) : "0.0";
  console.log("");
  console.log(`Profile: ${activeProfileId} (${profileConfig.report?.defaults?.student_name || "-"} / ${profileConfig.auth?.student_id || "-"})`);
  console.log(`Week: ${summary.current_week ?? "-"} / ${profileConfig.course?.total_weeks || "-"}`);
  console.log(`Progress: ${summary.total_completed} / ${totalExpected} (${percent}%)`);
  console.log(`Layout: ${profileManager.getActiveProfile().data_layout}`);
}

async function shutdown(server, signal) {
  console.log("Shutting down...");
  const timeout = setTimeout(() => {
    server.forceClose?.();
  }, SHUTDOWN_TIMEOUT_MS);

  try {
    await server.beginShutdown?.();
    console.log("Shutdown complete.");
    if (signal) {
      process.exitCode = 0;
    }
  } finally {
    clearTimeout(timeout);
  }
}

if (require.main === module) {
  const handleFatal = (label) => (error) => {
    console.error(`${label}:`, error);
    process.exitCode = 1;
  };

  process.on("uncaughtException", handleFatal("Uncaught exception"));
  process.on("unhandledRejection", handleFatal("Unhandled rejection"));

  startServer()
    .then(async (server) => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : getPort();
      const url = `http://${HOST}:${port}`;
      console.log(`AutoLecture Dashboard running at ${url}`);
      await printStartupSummary();
      maybeOpenBrowser(url);

      const handleSignal = (signal) => {
        shutdown(server, signal).catch((error) => {
          console.error(`Dashboard shutdown failed on ${signal}:`, error);
          process.exitCode = 1;
        });
      };

      process.on("SIGINT", handleSignal);
      process.on("SIGTERM", handleSignal);
    })
    .catch((error) => {
      console.error("Failed to start AutoLecture Dashboard:", error);
      process.exitCode = 1;
    });
}

module.exports = {
  HOST,
  PUBLIC_DIR,
  SHUTDOWN_TIMEOUT_MS,
  createServer,
  getMimeType,
  getPort,
  printStartupSummary,
  serveStatic,
  shouldOpenBrowser,
  startServer
};
