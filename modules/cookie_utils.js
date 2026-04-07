const fs = require("fs/promises");

async function readCookiesFile(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const cookies = JSON.parse(raw);
    return Array.isArray(cookies) ? cookies : [];
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function isValidCookie(cookie, nowSeconds = Date.now() / 1000) {
  if (!cookie || typeof cookie !== "object") {
    return false;
  }

  if (cookie.expires === -1 || cookie.expires === 0 || cookie.expires === undefined || cookie.expires === null || cookie.expires === "") {
    return true;
  }

  const expires = Number(cookie.expires);
  if (!Number.isFinite(expires)) {
    return false;
  }

  return expires > nowSeconds;
}

function filterValidCookies(cookies, nowSeconds = Date.now() / 1000) {
  if (!Array.isArray(cookies)) {
    return [];
  }
  return cookies.filter((cookie) => isValidCookie(cookie, nowSeconds));
}

function hasValidSession(cookies, sessionNames = ["JSESSIONID", "SESSION"]) {
  return filterValidCookies(cookies).some((cookie) => sessionNames.includes(cookie.name));
}

module.exports = {
  readCookiesFile,
  isValidCookie,
  filterValidCookies,
  hasValidSession
};
