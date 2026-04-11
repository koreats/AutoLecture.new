const fs = require("fs/promises");
const path = require("path");
const { chromium } = require("playwright");

const settings = require(path.join(__dirname, "..", "modules", "config_loader.js"));
const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));
const telegram = require(path.join(__dirname, "..", "modules", "telegram_handler.js"));
const { filterValidCookies, hasValidSession } = require(path.join(__dirname, "..", "modules", "cookie_utils.js"));
const { resolveDataFile, resolveSettingsPath } = require(path.join(__dirname, "..", "modules", "profile_manager.js"));

const defaultCookiesPath = resolveDataFile("cookies.json");
const authPendingPath = resolveDataFile("auth_pending.json");
const authConfirmedPath = resolveDataFile("auth_confirmed.json");
const lmsDashboardUrl = settings.site.lms_lecture_url;
const kakaoAuthKeyword = settings.auth?.kakao_auth_keyword || "인증완료";
const kakaoCompletionTimeoutMs = settings.auth?.kakao_completion_timeout_ms ?? 300000;
const kakaoAuthMaxAttempts = 3;

class AuthDeniedError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthDeniedError";
  }
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

function getBrowserProfileDir(profileKey = "playback") {
  const configKey = `profile_dir_${profileKey}`;
  const configuredProfileDir = settings.browser[configKey] || settings.browser.profile_dir;
  return resolveSettingsPath(configuredProfileDir);
}

async function saveCookies(context, cookiesPath = defaultCookiesPath) {
  const cookies = await context.cookies();
  const validCookies = filterValidCookies(cookies);
  await ensureDir(path.dirname(cookiesPath));
  await fs.writeFile(cookiesPath, `${JSON.stringify(cookies, null, 2)}\n`, "utf8");
  console.log(`Saved cookies to ${cookiesPath} (${validCookies.length}/${cookies.length} valid, session=${hasValidSession(cookies) ? "yes" : "no"})`);
}

async function fillIfPresent(page, selector, value) {
  if (!selector) {
    return;
  }
  const locator = page.locator(selector).first();
  if (await locator.count()) {
    await locator.fill(value);
  }
}

async function clickIfPresent(page, selector, options = {}) {
  if (!selector) {
    return false;
  }
  const locator = page.locator(selector).first();
  if (await locator.count()) {
    const visible = await locator.isVisible().catch(() => false);
    if (!visible) {
      return false;
    }
    await locator.click({
      force: Boolean(options.force)
    });
    return true;
  }
  return false;
}

async function waitForPostLogin(page) {
  const timeoutMs = settings.auth?.kakao_completion_timeout_ms ?? 300000;
  const checks = [
    page.waitForURL((url) => url.toString().indexOf(settings.site.lms_base_url) === 0, {
      timeout: timeoutMs
    }),
    page.waitForURL("**/html/main/index.html?portalPage=portal_main*", {
      timeout: timeoutMs
    }),
    selectors.portal_home?.main_nav
      ? page.locator(selectors.portal_home.main_nav).first().waitFor({
        state: "visible",
        timeout: timeoutMs
      })
      : Promise.reject(new Error("portal_home.main_nav selector missing")),
    selectors.portal_home?.user_info
      ? page.locator(selectors.portal_home.user_info).first().waitFor({
        state: "visible",
        timeout: timeoutMs
      })
      : Promise.reject(new Error("portal_home.user_info selector missing"))
  ];

  try {
    await Promise.any(checks);
  } catch (error) {
    throw new Error("Post-login redirect did not reach portal home or LMS");
  }
}

async function gotoWithAbortRecovery(page, url) {
  try {
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
  } catch (error) {
    if (!String(error.message).includes("net::ERR_ABORTED")) {
      throw error;
    }

    await page.waitForLoadState("domcontentloaded", {
      timeout: 60000
    }).catch(() => {});
  }
}

async function waitForKakaoModal(page) {
  const modalSelector = selectors.kakao_modal?.modal;
  if (!modalSelector) {
    return;
  }

  console.log(`Waiting for Kakao modal presence: ${modalSelector}`);
  const modal = page.locator(modalSelector).first();
  await modal.waitFor({
    state: "attached",
    timeout: settings.auth?.kakao_modal_timeout_ms ?? 30000
  });
  const visible = await modal.isVisible().catch(() => false);
  console.log(`Kakao modal attached (visible=${visible})`);
}

async function ensureChecked(page, selector) {
  if (!selector) {
    return;
  }

  const locator = page.locator(selector).first();
  if (!(await locator.count())) {
    return;
  }

  const checked = await locator.isChecked().catch(() => false);
  if (checked) {
    return;
  }

  await locator.check({ force: true }).catch(async () => {
    await locator.evaluate((element) => {
      element.checked = true;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  });
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function removeFileIfExists(filePath) {
  await fs.rm(filePath, { force: true }).catch(() => {});
}

async function writeAuthPendingFile(attempt) {
  await ensureDir(path.dirname(authPendingPath));
  await fs.writeFile(authPendingPath, `${JSON.stringify({
    requested_at: new Date().toISOString(),
    keyword: kakaoAuthKeyword,
    attempt
  }, null, 2)}\n`, "utf8");
}

async function waitForAuthConfirm(timeoutMs = 300000, attempt = 1) {
  await removeFileIfExists(authConfirmedPath);
  await writeAuthPendingFile(attempt);
  console.log(`Auth pending file written: ${authPendingPath} (attempt=${attempt})`);

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fileExists(authConfirmedPath)) {
      console.log(`Auth confirmation file detected: ${authConfirmedPath}`);
      await removeFileIfExists(authConfirmedPath);
      await removeFileIfExists(authPendingPath);
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  console.log(`Auth confirmation wait timed out after ${timeoutMs}ms (attempt=${attempt})`);
  await removeFileIfExists(authPendingPath);
  return false;
}

function buildKakaoRetryMessage(attempt) {
  return [
    "🔐 카카오톡 인증이 필요합니다.",
    "카카오톡으로 인증 요청을 보냈습니다.",
    "스마트폰에서 카카오톡 인증을 완료한 후 '인증완료'를 입력해주세요.",
    `⏰ 5분 내로 응답해주세요. (${attempt}/${kakaoAuthMaxAttempts}회)`
  ].join("\n");
}

async function waitForKakaoConfirmation() {
  for (let attempt = 1; attempt <= kakaoAuthMaxAttempts; attempt += 1) {
    const requestMessage = buildKakaoRetryMessage(attempt);
    console.log(`Sending Kakao auth request via Telegram (${attempt}/${kakaoAuthMaxAttempts})`);
    await telegram.send(requestMessage);

    const confirmed = await waitForAuthConfirm(kakaoCompletionTimeoutMs, attempt);
    if (confirmed) {
      return;
    }

    if (attempt >= kakaoAuthMaxAttempts) {
      await telegram.send("❌ 카카오톡 인증 응답 시간이 3회 연속 초과되어 로그인을 중단합니다.");
      throw new Error("Kakao auth confirmation timed out after 3 file-signal requests");
    }

    console.log(`Kakao auth request timed out on attempt ${attempt}, retrying`);
  }
}

async function main(options = {}) {
  const profileKey = options.profileKey || "playback";
  const owner = options.owner || profileKey;
  if (owner === "worker") {
    throw new AuthDeniedError("Worker lane is not allowed to perform interactive login");
  }

  const profileDir = options.profileDir || getBrowserProfileDir(profileKey);
  const cookiesPath = options.cookiesPath || defaultCookiesPath;
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: settings.browser.headless,
    viewport: {
      width: settings.browser.viewport_width,
      height: settings.browser.viewport_height
    }
  });

  const page = context.pages()[0] || await context.newPage();

  try {
    console.log(`Opening portal login: ${settings.site.portal_login_url}`);
    await page.goto(settings.site.portal_login_url, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
    console.log(`Portal login page ready: ${page.url()}`);

    const studentIdSelector = selectors.login?.student_id_input;
    const studentInputVisible = studentIdSelector
      ? await page.locator(studentIdSelector).first().isVisible().catch(() => false)
      : false;

    if (!studentInputVisible) {
      console.log("Kakao form is not immediately visible, trying tab click");
      await clickIfPresent(page, selectors.login?.kakao_tab);
    }

    console.log("Filling login form");
    await fillIfPresent(page, selectors.login?.student_id_input, settings.auth.student_id);
    await fillIfPresent(page, selectors.login?.birth_date_input, settings.auth.birth_date);

    if (selectors.login?.privacy_agreement_checkbox) {
      console.log("Ensuring privacy agreement is checked");
      await ensureChecked(page, selectors.login.privacy_agreement_checkbox);
    }

    const clicked = await clickIfPresent(page, selectors.login?.login_button, { force: true });
    if (!clicked) {
      throw new Error("Login button selector was not found");
    }
    console.log("Clicked login button");

    await waitForKakaoModal(page);
    await waitForKakaoConfirmation();

    if (selectors.kakao_modal?.auth_complete_button) {
      console.log("Trying Kakao auth complete button");
      const clickedAuthComplete = await clickIfPresent(page, selectors.kakao_modal.auth_complete_button, { force: true });
      console.log(`Kakao auth complete button clicked=${clickedAuthComplete}`);
    }

    console.log("Waiting for post-login redirect");
    await waitForPostLogin(page);
    console.log(`Post-login landing page: ${page.url()}`);
    await gotoWithAbortRecovery(page, lmsDashboardUrl);
    await page.waitForTimeout(settings.browser.wait_after_navigation_ms);
    console.log(`LMS dashboard ready: ${page.url()}`);

    await saveCookies(context, cookiesPath);
    console.log("Login OK");
  } finally {
    await context.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Login FAIL: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  AuthDeniedError,
  main
};
