const path = require("node:path");
const { URL } = require("node:url");
const { sendJSON, sendError } = require(path.join(__dirname, "helpers.js"));

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function matchRoute(urlPath, pattern) {
  const urlSegments = String(urlPath || "")
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment));
  const patternSegments = String(pattern || "")
    .split("/")
    .filter(Boolean);

  if (urlSegments.length !== patternSegments.length) {
    return null;
  }

  const params = {};
  for (let index = 0; index < patternSegments.length; index += 1) {
    const patternSegment = patternSegments[index];
    const urlSegment = urlSegments[index];
    if (patternSegment.startsWith(":")) {
      params[patternSegment.slice(1)] = urlSegment;
      continue;
    }
    if (patternSegment !== urlSegment) {
      return null;
    }
  }

  return params;
}

class Router {
  constructor() {
    this.routes = [];
  }

  register(method, pattern, handler) {
    this.routes.push({ method, pattern, handler });
  }

  get(pattern, handler) {
    this.register("GET", pattern, handler);
  }

  post(pattern, handler) {
    this.register("POST", pattern, handler);
  }

  put(pattern, handler) {
    this.register("PUT", pattern, handler);
  }

  delete(pattern, handler) {
    this.register("DELETE", pattern, handler);
  }

  async handle(req, res) {
    const method = (req.method || "GET").toUpperCase();
    const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = requestUrl.pathname;

    for (const route of this.routes) {
      if (route.method !== method) {
        continue;
      }
      const params = matchRoute(pathname, route.pattern);
      if (!params) {
        continue;
      }

      req.params = params;
      req.query = Object.fromEntries(requestUrl.searchParams.entries());
      req.pathname = pathname;

      if (["POST", "PUT", "PATCH"].includes(method)) {
        try {
          req.body = await parseBody(req);
        } catch (error) {
          sendError(res, error.message, 400, undefined, "INVALID_JSON_BODY");
          return;
        }
      } else {
        req.body = {};
      }

      try {
        await route.handler(req, res);
      } catch (error) {
        sendError(res, error.message || "Internal Server Error", error.statusCode || 500, undefined, error.code);
      }
      return;
    }

    sendError(res, `Route not found: ${method} ${pathname}`, 404);
  }
}

const router = new Router();

require(path.join(__dirname, "api_state.js"))(router);
require(path.join(__dirname, "api_profile.js"))(router);
require(path.join(__dirname, "api_data.js"))(router);
require(path.join(__dirname, "api_notices.js"))(router);
require(path.join(__dirname, "api_materials.js"))(router);
require(path.join(__dirname, "api_system.js"))(router);

module.exports = {
  router,
  sendJSON,
  sendError,
  parseBody,
  matchRoute,
  handle: router.handle.bind(router)
};
