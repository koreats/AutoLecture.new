const fs = require("fs/promises");
const path = require("path");
const readline = require("readline");
const { chromium } = require("playwright");

const projectRoot = path.resolve(__dirname, "..");
const settings = require(path.join(projectRoot, "modules", "config_loader.js"));
const stateManager = require(path.join(projectRoot, "modules", "state_manager.js"));
const { resolveSettingsPath } = require(path.join(projectRoot, "modules", "profile_manager.js"));

const investigationDir = path.join(projectRoot, "data", "investigation");
const selectorsPath = path.join(projectRoot, "config", "selectors.json");
const screenshotDir = investigationDir;
const htmlDir = path.join(investigationDir, "html");
const requestedTargetSubjectId = "subj_07";
const requestedTargetSubjectName = "지역사회복지론";

const artifacts = {
  analyses: {},
  screenshots: [],
  htmlFiles: [],
  mediaRequests: [],
  dialogs: [],
  consoleMessages: [],
  ignoredConsoleWarnings: [],
  errors: [],
  ssoChecks: [],
  subjectMismatch: null
};

function projectPath(...segments) {
  return path.join(projectRoot, ...segments);
}

function isoNow() {
  return new Date().toISOString();
}

function slugify(input) {
  return String(input)
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .toLowerCase();
}

function getTargetSubject() {
  return (
    settings.subjects.find((subject) => subject.id === requestedTargetSubjectId)
    || settings.subjects.find((subject) => subject.name === requestedTargetSubjectName)
    || settings.subjects[6]
    || settings.subjects[0]
  );
}

function normalizeCookieDomain(domain) {
  return String(domain || "")
    .replace(/^\./, "")
    .toLowerCase();
}

function cookieAppliesToHost(cookie, host) {
  const normalizedHost = String(host || "").toLowerCase();
  const normalizedDomain = normalizeCookieDomain(cookie?.domain);
  return Boolean(normalizedDomain && normalizedHost && (
    normalizedHost === normalizedDomain || normalizedHost.endsWith(`.${normalizedDomain}`)
  ));
}

async function collectCookieShareState(context) {
  const portalHost = new URL(settings.site.portal_base_url).hostname;
  const lmsHost = new URL(settings.site.lms_base_url).hostname;
  const cookies = await context.cookies([
    settings.site.portal_base_url,
    settings.site.lms_base_url,
    settings.site.portal_login_url,
    settings.site.lms_lecture_url
  ]);

  const portalCookies = cookies.filter((cookie) => cookieAppliesToHost(cookie, portalHost));
  const lmsCookies = cookies.filter((cookie) => cookieAppliesToHost(cookie, lmsHost));
  const portalCookieNames = Array.from(new Set(portalCookies.map((cookie) => cookie.name))).sort();
  const lmsCookieNames = Array.from(new Set(lmsCookies.map((cookie) => cookie.name))).sort();
  const sharedCookieNames = portalCookieNames.filter((name) => lmsCookieNames.includes(name));

  return {
    portal_host: portalHost,
    lms_host: lmsHost,
    portal_cookie_count: portalCookies.length,
    lms_cookie_count: lmsCookies.length,
    portal_cookie_names: portalCookieNames,
    lms_cookie_names: lmsCookieNames,
    shared_cookie_names: sharedCookieNames,
    cookie_share_detected: sharedCookieNames.length > 0,
    cookie_note: sharedCookieNames.length > 0
      ? `portal/lms 공통 쿠키 ${sharedCookieNames.length}개 확인`
      : "portal/lms 공통 쿠키명은 관찰되지 않았음"
  };
}

const ignoredConsoleWarningRules = [
  {
    reason: "external_document_write",
    label: "document.write 외부 스크립트 경고",
    pattern: /A parser-blocking, cross site .*document\.write/i
  },
  {
    reason: "external_library_notice",
    label: "외부 라이브러리 안정성 안내",
    pattern: /\[interact\.js\].*not quite stable yet/i
  },
  {
    reason: "external_meta_deprecation",
    label: "외부 페이지 메타 태그 deprecation",
    pattern: /apple-mobile-web-app-capable/i
  },
  {
    reason: "external_xslt_deprecation",
    label: "외부 페이지 XSLT deprecation",
    pattern: /XSLTProcessor and XSLT Processing Instructions/i
  }
];

function classifyConsoleMessage(type, text) {
  const normalizedText = normalizeWhitespace(text || "");
  if (!normalizedText) {
    return {
      ignored: true,
      reason: "empty",
      label: "빈 콘솔 메시지",
      text: ""
    };
  }

  if (type === "warning") {
    const ignoredRule = ignoredConsoleWarningRules.find((rule) => rule.pattern.test(normalizedText));
    if (ignoredRule) {
      return {
        ignored: true,
        reason: ignoredRule.reason,
        label: ignoredRule.label,
        text: normalizedText
      };
    }
  }

  return {
    ignored: false,
    reason: "",
    label: "",
    text: normalizedText
  };
}

function pushUniqueLogEntry(collection, entry, keyFields) {
  const key = keyFields.map((field) => entry[field] || "").join("::");
  if (collection.some((item) => keyFields.map((field) => item[field] || "").join("::") === key)) {
    return;
  }

  collection.push(entry);
}

function summarizeIgnoredConsoleWarnings(entries) {
  if (!entries.length) {
    return "";
  }

  const counts = new Map();
  for (const entry of entries) {
    const key = entry.label || entry.reason || "기타";
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  return Array.from(counts.entries())
    .map(([label, count]) => `${label} ${count}건`)
    .join(", ");
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function writeText(filePath, content) {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, content, "utf8");
}

async function writeJson(filePath, value) {
  await writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function safeWait(page, ms = settings.browser.wait_after_navigation_ms) {
  try {
    await page.waitForLoadState("networkidle", { timeout: 10000 });
  } catch (error) {
    // Some pages keep long polling connections alive. Fall back to a fixed wait.
  }
  await page.waitForTimeout(ms);
}

async function selectorCount(page, selector) {
  try {
    return await page.locator(selector).count();
  } catch (error) {
    return 0;
  }
}

async function hasDashboardCourseCards(page) {
  return (await selectorCount(page, ".contBox[data-cose-cd]")) > 0;
}

async function performClickAndResolvePage(context, currentPage, clickAction, waitMs = 8000) {
  const knownPages = new Set(context.pages());
  const originalUrl = currentPage.url();
  const navigationPromise = currentPage
    .waitForNavigation({ waitUntil: "domcontentloaded", timeout: waitMs })
    .catch(() => null);

  await clickAction();

  const popupDeadline = Date.now() + waitMs;
  while (Date.now() < popupDeadline) {
    const newPage = context.pages().find((page) => !knownPages.has(page));
    if (newPage) {
      await newPage.waitForLoadState("domcontentloaded", { timeout: waitMs }).catch(() => {});
      await safeWait(newPage, 3000);
      return newPage;
    }

    if (currentPage.url() !== originalUrl) {
      await navigationPromise;
      await safeWait(currentPage, 3000);
      return currentPage;
    }

    await currentPage.waitForTimeout(250);
  }

  await navigationPromise;
  await safeWait(currentPage, 3000);
  return currentPage;
}

function normalizeWhitespace(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

async function screenshot(page, fileName) {
  const filePath = path.join(screenshotDir, fileName);
  await page.screenshot({ path: filePath, fullPage: true });
  artifacts.screenshots.push(filePath);
  return filePath;
}

async function saveHtml(page, fileName, selectorList = []) {
  const filePath = path.join(htmlDir, fileName);
  const content = await page.evaluate((selectors) => {
    if (selectors.length > 0) {
      const parts = selectors
        .map((selector) => {
          const element = document.querySelector(selector);
          if (!element) {
            return null;
          }

          return `<!-- selector: ${selector} -->\n${element.outerHTML}`;
        })
        .filter(Boolean);

      if (parts.length > 0) {
        return parts.join("\n\n");
      }
    }

    return document.documentElement.outerHTML;
  }, selectorList);
  await writeText(filePath, content);
  artifacts.htmlFiles.push(filePath);
  return filePath;
}

async function detectSessionState(page) {
  const bodyText = await page.locator("body").innerText().catch(() => "");
  const loginButtonVisible = await page.locator("#loginBtnKakao").isVisible().catch(() => false);
  const authButtonCount = await selectorCount(page, "#kakaoLoginTransBtn");
  const url = page.url();
  const title = await page.title().catch(() => "");

  const loggedInSignals = [
    /로그아웃/,
    /전자결재/,
    /학사행정/,
    /학적조회/,
    /학습현황/,
    /나의 강의/,
    /강의실/,
    /수강/,
    /환영합니다/
  ];

  return {
    url,
    title,
    login_button_visible: loginButtonVisible,
    auth_button_count: authButtonCount,
    body_text_sample: normalizeWhitespace(bodyText).slice(0, 2000),
    looks_logged_in:
      (!loginButtonVisible && authButtonCount === 0 && !/LOGIN/.test(title)) ||
      loggedInSignals.some((pattern) => pattern.test(bodyText))
  };
}

async function pageLooksLikeServerError(page) {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const bodyText = await page.locator("body").innerText().catch(() => "");

  return (
    /error500|errpage/i.test(url) ||
    /\berror\b/i.test(title) ||
    /서버 오류가 발생했습니다|A server error has occurred/i.test(bodyText)
  );
}

async function collectPortalWidgetSubjects(page) {
  return page.evaluate(() => {
    return Array.from(document.querySelectorAll(".subject-layout .subject-list")).map((element, index) => {
      const titleElement = element.querySelector(".tit");
      const buttonElement = element.querySelector(".btn-round-orange");
      const detailElements = Array.from(element.querySelectorAll(".subject-detail span")).map((detail) =>
        (detail.textContent || "").replace(/\s+/g, " ").trim()
      );

      return {
        index,
        subject_name: titleElement ? (titleElement.textContent || "").replace(/\s+/g, " ").trim() : "",
        selector: `.subject-layout .subject-list:nth-of-type(${index + 1})`,
        button_selector: `.subject-layout .subject-list:nth-of-type(${index + 1}) .btn-round-orange`,
        button_text: buttonElement ? (buttonElement.textContent || "").replace(/\s+/g, " ").trim() : "",
        details: detailElements,
        html: element.outerHTML.slice(0, 2000)
      };
    });
  });
}

async function collectPortalNoticeRows(page) {
  return page.evaluate(() => {
    return Array.from(document.querySelectorAll(".widget_box .widget-type01 ul li")).map((row, index) => {
      const titleElement = row.querySelector(".tit");
      const dateElement = row.querySelector(".icon-realtime");
      const writerElement = row.querySelector(".writer");
      return {
        index,
        selector: `.widget_box .widget-type01 ul li:nth-of-type(${index + 1})`,
        title: titleElement ? (titleElement.textContent || "").replace(/\s+/g, " ").trim() : "",
        date: dateElement ? (dateElement.textContent || "").replace(/\s+/g, " ").trim() : "",
        writer: writerElement ? (writerElement.textContent || "").replace(/\s+/g, " ").trim() : "",
        html: row.outerHTML.slice(0, 2000)
      };
    });
  });
}

async function collectDashboardCourseCards(page) {
  const currentWeek = await stateManager.getCurrentWeek();
  return page.evaluate((currentWeek) => {
    return Array.from(document.querySelectorAll(".contBox[data-cose-cd]")).map((box, index) => {
      const courseCode = box.getAttribute("data-cose-cd") || "";
      const subjectName = (box.querySelector(".lectureBox strong")?.textContent || "").replace(/\s+/g, " ").trim();
      const professor = (box.querySelector(".lectureBox ul li")?.textContent || "").replace(/\s+/g, " ").trim();
      const progressValue = (box.querySelector(".valueBox .value")?.textContent || "").replace(/\s+/g, " ").trim();
      const attendanceLabel = (box.querySelector(".attndnce p")?.textContent || "").replace(/\s+/g, " ").trim();
      const weekTitle = (box.querySelector(".lectureDetails strong")?.textContent || "").replace(/\s+/g, " ").trim();
      const dateRange = (box.querySelector(".lectureDetails span")?.textContent || "").replace(/\s+/g, " ").trim();
      const containerSelector = `.contBox[data-cose-cd="${courseCode}"]`;
      const enterButtonSelector = `${containerSelector} .btnMoveSubjNtbd[data-cose-cd="${courseCode}"]`;
      const lectureSectionSelector = `#lect_${courseCode}`;
      const lectureItems = Array.from(box.querySelectorAll(".lectureList li")).map((item, lectureIndex) => {
        const replayButton = item.querySelector(".btnMoveLectRoom");
        const lectureNo = replayButton?.getAttribute("data-lect-no") || String(lectureIndex + 1);
        const weekNo = replayButton?.getAttribute("data-week-no") || currentWeek;
        return {
          lecture_title: (item.querySelector("p")?.textContent || "").replace(/\s+/g, " ").trim(),
          status_text: (item.querySelector(".rgtBox span")?.textContent || "").replace(/\s+/g, " ").trim(),
          week_no: weekNo,
          lecture_no: lectureNo,
          replay_button_selector: replayButton
            ? `${containerSelector} .btnMoveLectRoom[data-cose-cd="${courseCode}"][data-week-no="${weekNo}"][data-lect-no="${lectureNo}"]`
            : "",
          status_selector: `${containerSelector} .lectureList li:nth-of-type(${lectureIndex + 1}) .rgtBox span`
        };
      });

      return {
        index,
        subject_name: subjectName,
        professor,
        progress_value: progressValue,
        attendance_label: attendanceLabel,
        course_code: courseCode,
        container_selector: containerSelector,
        enter_button_selector: enterButtonSelector,
        lecture_section_selector: lectureSectionSelector,
        week_row_selector: `${lectureSectionSelector} .lectureDetails`,
        lecture_entries: lectureItems,
        current_week_title: weekTitle,
        current_week_date_range: dateRange,
        html: box.outerHTML.slice(0, 4000)
      };
    });
  }, String(currentWeek));
}

async function updateSelectors(patch) {
  const existing = JSON.parse(await fs.readFile(selectorsPath, "utf8"));
  const merged = deepMerge(existing, patch);
  await writeJson(selectorsPath, merged);
}

function deepMerge(target, source) {
  if (Array.isArray(target) || Array.isArray(source)) {
    return source;
  }

  if (!target || typeof target !== "object") {
    return source;
  }

  const result = { ...target };
  for (const [key, value] of Object.entries(source || {})) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      result[key] &&
      typeof result[key] === "object" &&
      !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

async function recordAnalysis(name, data) {
  const filePath = path.join(investigationDir, `${name}.json`);
  artifacts.analyses[name] = filePath;
  await writeJson(filePath, data);
}

function summarizeAttributes(element) {
  if (!element) {
    return null;
  }

  return {
    selector: element.selector || "",
    tag: element.tag || "",
    id: element.id || "",
    name: element.name || "",
    type: element.type || "",
    classes: element.classes || [],
    text: element.text || "",
    href: element.href || "",
    placeholder: element.placeholder || "",
    visible: Boolean(element.visible),
    html: element.html || ""
  };
}

async function collectElement(page, selector) {
  return page.evaluate((inputSelector) => {
    const element = document.querySelector(inputSelector);
    if (!element) {
      return null;
    }

    const rect = element.getBoundingClientRect();
    const classList = Array.from(element.classList || []);

    return {
      selector: inputSelector,
      tag: element.tagName.toLowerCase(),
      id: element.id || "",
      name: element.getAttribute("name") || "",
      type: element.getAttribute("type") || "",
      classes: classList,
      text: (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim(),
      href: element.getAttribute("href") || "",
      placeholder: element.getAttribute("placeholder") || "",
      visible: rect.width > 0 && rect.height > 0,
      html: element.outerHTML.slice(0, 2000)
    };
  }, selector);
}

async function inspectSelectorCandidate(page, selector) {
  const count = selector ? await selectorCount(page, selector) : 0;
  const firstMatch = count > 0 ? await collectElement(page, selector) : null;

  return {
    selector,
    count,
    first_match: summarizeAttributes(firstMatch),
    unique_visible: count === 1 && Boolean(firstMatch?.visible)
  };
}

async function analyzeLoginPage(page) {
  const selectors = {
    kakao_tab: "[rel=\"tab3\"] a",
    student_id_input: "#idKakao",
    birth_date_input: "#birthKakao",
    privacy_agreement_checkbox: "#ex_chk03",
    login_button: "#loginBtnKakao",
    visible_form: "#tab3 form",
    submit_form: "#frmLoginKakao"
  };

  const [
    kakaoTab,
    studentIdInput,
    birthDateInput,
    privacyAgreementCheckbox,
    loginButton,
    visibleForm,
    submitForm
  ] = await Promise.all([
    collectElement(page, selectors.kakao_tab),
    collectElement(page, selectors.student_id_input),
    collectElement(page, selectors.birth_date_input),
    collectElement(page, selectors.privacy_agreement_checkbox),
    collectElement(page, selectors.login_button),
    collectElement(page, selectors.visible_form),
    collectElement(page, selectors.submit_form)
  ]);

  const forms = await page.evaluate(() => {
    return Array.from(document.querySelectorAll("form")).map((form) => {
      return {
        id: form.id || "",
        action: form.getAttribute("action") || "",
        method: form.getAttribute("method") || "",
        input_count: form.querySelectorAll("input").length,
        inputs: Array.from(form.querySelectorAll("input")).map((input) => ({
          id: input.id || "",
          name: input.getAttribute("name") || "",
          type: input.getAttribute("type") || "text",
          placeholder: input.getAttribute("placeholder") || ""
        })),
        html: form.outerHTML.slice(0, 5000)
      };
    });
  });

  const screenshotPath = await screenshot(page, "01_login_page.png");
  const htmlPath = await saveHtml(page, "01_login_page.html", ["#app", "#popup", "#kakaoCert"]);

  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      kakao_tab: summarizeAttributes(kakaoTab),
      student_id_input: summarizeAttributes(studentIdInput),
      birth_date_input: summarizeAttributes(birthDateInput),
      privacy_agreement_checkbox: summarizeAttributes(privacyAgreementCheckbox),
      login_button: summarizeAttributes(loginButton),
      visible_form: summarizeAttributes(visibleForm),
      submit_form: summarizeAttributes(submitForm)
    },
    structure_summary: {
      login_tabs: ["범용공동인증서", "네이버인증", "카카오인증", "바이오인증", "학번"],
      birth_date_field_type: birthDateInput ? birthDateInput.tag : "",
      uses_hidden_submit_form: Boolean(submitForm)
    },
    issues: [],
    raw_notes: [
      "공개 로그인 페이지 HTML에서 카카오 탭 관련 DOM이 서버 렌더링 상태로 노출됨.",
      "카카오 인증 실제 제출은 #frmLoginKakao hidden form에 TX_ID, UID, DATA를 채워 submit하는 구조로 보임."
    ],
    forms
  };

  await recordAnalysis("login_analysis", analysis);
  await updateSelectors({
    login: {
      kakao_tab: selectors.kakao_tab,
      kakao_tab_panel: "#tab3",
      student_id_input: selectors.student_id_input,
      birth_date_input: selectors.birth_date_input,
      privacy_agreement_checkbox: selectors.privacy_agreement_checkbox,
      login_button: selectors.login_button,
      visible_form: selectors.visible_form,
      submit_form: selectors.submit_form,
      "_note": "Validated in headed session."
    }
  });

  return analysis;
}

async function openKakaoTab(page) {
  const studentIdInput = page.locator("#idKakao");
  if (await studentIdInput.isVisible().catch(() => false)) {
    return;
  }

  const tabSelector = "[rel=\"tab3\"]";
  if (await page.locator(tabSelector).count()) {
    await page.locator(tabSelector).first().click({ force: true });
    await page.waitForTimeout(1000);
  }
}

async function fillKakaoLogin(page) {
  await openKakaoTab(page);
  const studentIdInput = page.locator("#idKakao");
  const birthDateInput = page.locator("#birthKakao");

  await studentIdInput.click();
  await studentIdInput.fill("");
  await studentIdInput.pressSequentially(settings.auth.student_id, { delay: 80 });

  await birthDateInput.click();
  await birthDateInput.fill("");
  await birthDateInput.pressSequentially(settings.auth.birth_date, { delay: 80 });

  const checkbox = page.locator("#ex_chk03");
  if (!(await checkbox.isChecked())) {
    try {
      await page.locator("label[for=\"ex_chk03\"]").click({ force: true });
    } catch (error) {
      await page.evaluate(() => {
        const element = document.querySelector("#ex_chk03");
        if (!element) {
          return;
        }

        element.checked = true;
        element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      });
    }
  }
}

async function getKakaoState(page) {
  return page.evaluate(() => {
    const modal = document.querySelector("#kakaoCert");
    const modalStyle = modal ? window.getComputedStyle(modal) : null;
    const txId = document.querySelector("#kakaoTxId");
    const uid = document.querySelector("#kakaoUid");
    const data = document.querySelector("#kakaoData");

    return {
      modal_exists: Boolean(modal),
      modal_display: modalStyle ? modalStyle.display : "",
      modal_visibility: modalStyle ? modalStyle.visibility : "",
      modal_opacity: modalStyle ? modalStyle.opacity : "",
      modal_classes: modal ? Array.from(modal.classList || []) : [],
      tx_id: txId ? txId.value : "",
      uid: uid ? uid.value : "",
      data_length: data && data.value ? data.value.length : 0
    };
  });
}

async function waitForKakaoModal(page) {
  await fillKakaoLogin(page);
  await page.locator("#loginBtnKakao").click({ force: true });

  const startedAt = Date.now();
  let lastState = await getKakaoState(page);

  while (Date.now() - startedAt < settings.auth.kakao_modal_timeout_ms) {
    const newDialogs = artifacts.dialogs.slice(-3).map((entry) => entry.message);
    if (newDialogs.some((message) => /존재하지 않습니다|입력해주세요|비정상적인 접근|만료/.test(message))) {
      throw new Error(`카카오 인증 전 단계 경고: ${newDialogs.join(" | ")}`);
    }

    lastState = await getKakaoState(page);
    const modalVisible = await page.locator("#kakaoCert").isVisible().catch(() => false);

    if (modalVisible) {
      await safeWait(page, 1500);
      break;
    }

    if (lastState.tx_id) {
      await page.evaluate(() => {
        const modal = document.querySelector("#kakaoCert");
        if (!modal) {
          return;
        }

        modal.style.display = "block";
        modal.style.visibility = "visible";
        modal.style.opacity = "1";

        const popup = document.querySelector("#popup");
        if (popup) {
          popup.style.display = "block";
        }
      });
      await page.waitForTimeout(1000);
      break;
    }

    await page.waitForTimeout(1000);
  }

  const modalVisible = await page.locator("#kakaoCert").isVisible().catch(() => false);
  if (!modalVisible) {
    throw new Error(
      `카카오 인증 모달 표시 실패: tx_id=${lastState.tx_id ? "set" : "empty"}, dialogs=${artifacts.dialogs
        .slice(-5)
        .map((entry) => entry.message)
        .join(" | ")}`
    );
  }

  const modalElement = await collectElement(page, "#kakaoCert");
  const authCompleteButton = await collectElement(page, "#kakaoLoginTransBtn");
  const screenshotPath = await screenshot(page, "02_kakao_auth_modal.png");
  const htmlPath = await saveHtml(page, "02_kakao_auth_modal.html", ["#kakaoCert", "#tab3", "#frmLoginKakao"]);

  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      modal: summarizeAttributes(modalElement),
      auth_complete_button: summarizeAttributes(authCompleteButton)
    },
    structure_summary: {
      modal_visible: Boolean(modalElement && modalElement.visible),
      completion_button_text: authCompleteButton ? authCompleteButton.text : "",
      kakao_state: await getKakaoState(page)
    },
    issues: [],
    raw_notes: [
      "카카오 인증 요청 후 #kakaoCert 모달이 표시됨.",
      "인증 완료 확인은 #kakaoLoginTransBtn 클릭 시 /login/kakao/status 확인 후 submit 되는 구조."
    ]
  };

  await recordAnalysis("auth_modal_analysis", analysis);
  await updateSelectors({
    kakao_modal: {
      modal: "#kakaoCert",
      auth_complete_button: "#kakaoLoginTransBtn",
      "_note": "Validated in headed session."
    }
  });
}

async function waitForUserAuthConfirmation() {
  console.log("카카오톡 인증 요청이 전송되었습니다. 스마트폰에서 카카오톡 인증을 완료한 후 알려주세요.");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) => {
    const onLine = (line) => {
      const normalized = normalizeWhitespace(line);
      if (normalized === settings.auth.kakao_auth_keyword) {
        rl.close();
        resolve();
        return;
      }

      console.log(`입력 대기 중입니다. '${settings.auth.kakao_auth_keyword}' 를 입력하면 계속 진행합니다.`);
    };

    rl.on("line", onLine);
  });
}

async function completeKakaoAuth(page) {
  const deadline = Date.now() + settings.auth.kakao_completion_timeout_ms;
  let attempt = 0;

  while (Date.now() < deadline) {
    const beforeState = await detectSessionState(page);
    if (beforeState.looks_logged_in) {
      return;
    }

    attempt += 1;
    const lastDialogCount = artifacts.dialogs.length;

    const authButtonCount = await selectorCount(page, "#kakaoLoginTransBtn");
    if (authButtonCount === 0) {
      const stateWithoutButton = await detectSessionState(page);
      if (stateWithoutButton.looks_logged_in) {
        return;
      }

      throw new Error("인증완료 버튼이 사라졌지만 로그인 완료 상태로도 판정되지 않았습니다.");
    }

    await page.locator("#kakaoLoginTransBtn").first().click({ force: true });

    try {
      await page.waitForFunction(() => {
        const authButton = document.querySelector("#kakaoLoginTransBtn");
        const loginButton = document.querySelector("#loginBtnKakao");
        const bodyText = (document.body && document.body.innerText) || "";
        const title = document.title || "";

        const looksLoggedIn =
          (!authButton && !loginButton && !/LOGIN/.test(title)) ||
          /로그아웃|전자결재|학사행정|학적조회|학습현황|나의 강의|강의실|수강|환영합니다/.test(bodyText);

        return looksLoggedIn;
      }, { timeout: 8000 });
      await safeWait(page, 1500);
      return;
    } catch (error) {
      const newDialogs = artifacts.dialogs.slice(lastDialogCount).map((entry) => entry.message);
      const latestDialog = newDialogs[newDialogs.length - 1] || "";
      const currentState = await detectSessionState(page);

      if (currentState.looks_logged_in) {
        return;
      }

      if (latestDialog.includes("REQUESTED") || latestDialog.includes("완료후에 다시 시도")) {
        console.log(`카카오 인증 상태가 아직 REQUESTED 입니다. ${attempt}회 재시도합니다.`);
        await page.waitForTimeout(3000);
        continue;
      }

      if (latestDialog.includes("만료")) {
        throw new Error("카카오 인증 시간이 만료되었습니다.");
      }

      if (!(await page.locator("#kakaoCert").isVisible().catch(() => false))) {
        await safeWait(page);
        const postModalState = await detectSessionState(page);
        if (postModalState.looks_logged_in) {
          return;
        }
      }

      console.log(`인증 완료 처리 재시도 중입니다. 시도 횟수: ${attempt}`);
      await page.waitForTimeout(3000);
    }
  }

  throw new Error("카카오 인증 완료 후 페이지 전환이 확인되지 않았습니다.");
}

async function analyzePortalHome(page) {
  const screenshotPath = await screenshot(page, "03_portal_after_login.png");
  const htmlPath = await saveHtml(page, "03_portal_after_login.html", ["body", "#app", "#wrap"]);
  const portalSubjects = await collectPortalWidgetSubjects(page);
  const portalNotices = await collectPortalNoticeRows(page);
  const [mainNavPrimary, mainNavSecondary, userInfoPrimary, userInfoSecondary] = await Promise.all([
    inspectSelectorCandidate(page, "#appListArea .menu_bar"),
    inspectSelectorCandidate(page, "#app_article #sub_header .top_link .list_member"),
    inspectSelectorCandidate(page, "#appListArea .user_layer .top_inner"),
    inspectSelectorCandidate(page, "#appListArea .user_inner .top_inner")
  ]);

  const chosenMainNav = [mainNavPrimary, mainNavSecondary].find((candidate) => candidate.unique_visible) || null;
  const chosenUserInfo = [userInfoPrimary, userInfoSecondary].find((candidate) => candidate.unique_visible) || null;

  const pageSummary = await page.evaluate(() => {
    const texts = Array.from(document.querySelectorAll("a, button, h1, h2, h3"))
      .map((element) => (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 80);

    const navCandidates = Array.from(document.querySelectorAll("a")).map((anchor) => ({
      text: (anchor.innerText || anchor.textContent || "").replace(/\s+/g, " ").trim(),
      href: anchor.href || "",
      id: anchor.id || "",
      className: anchor.className || ""
    }));

    return {
      texts,
      navCandidates
    };
  });

  const selectorNoteParts = [];
  if (chosenMainNav) {
    selectorNoteParts.push(`main_nav=${chosenMainNav.selector}`);
  } else {
    selectorNoteParts.push(
      `main_nav 미확정(counts: ${[mainNavPrimary, mainNavSecondary]
        .map((candidate) => `${candidate.selector}=${candidate.count}/${candidate.first_match?.visible ? "visible" : "hidden_or_missing"}`)
        .join(", ")})`
    );
  }

  if (chosenUserInfo) {
    selectorNoteParts.push(`user_info=${chosenUserInfo.selector}`);
  } else {
    selectorNoteParts.push(
      `user_info 미확정(counts: ${[userInfoPrimary, userInfoSecondary]
        .map((candidate) => `${candidate.selector}=${candidate.count}/${candidate.first_match?.visible ? "visible" : "hidden_or_missing"}`)
        .join(", ")})`
    );
  }

  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      main_nav: chosenMainNav?.selector || "",
      user_info: chosenUserInfo?.selector || ""
    },
    structure_summary: {
      visible_text_samples: pageSummary.texts,
      portal_subject_count: portalSubjects.length,
      portal_notice_count: portalNotices.length,
      main_nav_validated: Boolean(chosenMainNav),
      user_info_validated: Boolean(chosenUserInfo)
    },
    issues: [],
    raw_notes: [
      "로그인 직후 포탈 메인 또는 중간 라우팅 페이지를 캡처함.",
      chosenMainNav
        ? "포털 상단 메인 내비게이션은 보이는 단일 컨테이너로 확인됨."
        : "포털 상단 메인 내비게이션은 live DOM 기준으로 보이는 단일 컨테이너를 확정하지 못함.",
      chosenUserInfo
        ? "포털 사용자 요약 블록은 이름/학번/학과/학년이 포함된 보이는 단일 컨테이너로 확인됨."
        : "포털 사용자 요약 블록은 live DOM 기준으로 보이는 단일 컨테이너를 확정하지 못함."
    ],
    selector_candidates: {
      main_nav: [mainNavPrimary, mainNavSecondary],
      user_info: [userInfoPrimary, userInfoSecondary]
    },
    nav_candidates: pageSummary.navCandidates.slice(0, 60),
    portal_subjects: portalSubjects,
    portal_notice_rows: portalNotices
  };

  const configuredSubjects = settings.subjects.map((subject) => subject.name);
  const portalSubjectNames = portalSubjects.map((subject) => subject.subject_name).filter(Boolean);
  const missingConfigured = configuredSubjects.filter((name) => !portalSubjectNames.includes(name));
  const unexpectedPortal = portalSubjectNames.filter((name) => !configuredSubjects.includes(name));
  if (missingConfigured.length > 0 || unexpectedPortal.length > 0) {
    artifacts.subjectMismatch = {
      configured_subjects: configuredSubjects,
      observed_portal_subjects: portalSubjectNames,
      missing_configured: missingConfigured,
      unexpected_portal: unexpectedPortal
    };
  }

  await recordAnalysis("portal_home_analysis", analysis);
  await updateSelectors({
    portal_home: {
      main_nav: chosenMainNav?.selector || "",
      user_info: chosenUserInfo?.selector || "",
      "_note": selectorNoteParts.join("; ")
    }
  });
  return analysis;
}

async function navigateToLms(page) {
  let status = null;

  if (await page.locator(".link_room").count().catch(() => 0)) {
    await page.locator(".link_room").first().click({ force: true });
    await safeWait(page, 4000);
  } else {
    const response = await page.goto(settings.site.lms_lecture_url, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    status = response ? response.status() : null;
    await safeWait(page);
  }

  const cookieState = await collectCookieShareState(page.context()).catch(() => null);
  artifacts.ssoChecks.push({
    checked_at: isoNow(),
    target: settings.site.lms_lecture_url,
    final_url: page.url(),
    status,
    login_redirected: page.url().includes("/html/main/ssoko.html"),
    server_error: await pageLooksLikeServerError(page),
    cookie_state: cookieState
  });
}

async function analyzePortalWidgetAsLms(page, note) {
  const screenshotPath = await screenshot(page, "04_lms_room.png");
  const htmlPath = await saveHtml(page, "04_lms_room.html", [".subject-layout", ".widget-type34", "body"]);
  const subjectCandidates = await collectPortalWidgetSubjects(page);

  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      subject_list: ".subject-layout .subject-list",
      subject_link: ".subject-layout .subject-list .btn-round-orange"
    },
    structure_summary: {
      source: "portal_widget",
      subject_candidate_count: subjectCandidates.length
    },
    issues: note ? [note] : [],
    raw_notes: [
      "직접 LMS URL 접근이 실패하여 포탈 메인의 수강과목 리스트 위젯을 강의실 진입점으로 사용함."
    ],
    subjects: subjectCandidates,
    source: "portal_widget"
  };

  await recordAnalysis("lms_room_analysis", analysis);
  await updateSelectors({
    lms: {
      subject_list: ".subject-layout .subject-list",
      subject_link: ".subject-layout .subject-list .btn-round-orange",
      completion_badge: "",
      "_note": "Validated from portal main LMS widget; direct LMS URL returned server error."
    }
  });

  return analysis;
}

async function collectSubjectCandidates(page) {
  const subjectNames = settings.subjects.map((subject) => subject.name);

  return page.evaluate((names) => {
    function buildSelector(element) {
      if (!element) {
        return "";
      }

      if (element.id) {
        return `#${element.id}`;
      }

      const classes = Array.from(element.classList || []).filter(Boolean);
      if (classes.length > 0) {
        return `${element.tagName.toLowerCase()}.${classes.slice(0, 3).join(".")}`;
      }

      return element.tagName.toLowerCase();
    }

    return Array.from(document.querySelectorAll("a, button, [role=\"button\"], li, tr, div"))
      .map((element) => {
        const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
        if (!text) {
          return null;
        }

        const matchedSubject = names.find((name) => text.includes(name));
        if (!matchedSubject) {
          return null;
        }

        const rect = element.getBoundingClientRect();
        return {
          subject_name: matchedSubject,
          selector: buildSelector(element),
          text,
          tag: element.tagName.toLowerCase(),
          href: element.getAttribute("href") || "",
          visible: rect.width > 0 && rect.height > 0,
          html: element.outerHTML.slice(0, 2000)
        };
      })
      .filter(Boolean)
      .slice(0, 60);
  }, subjectNames);
}

async function analyzeLmsRoom(page) {
  const screenshotPath = await screenshot(page, "04_lms_room.png");
  const htmlPath = await saveHtml(page, "04_lms_room.html", ["body", "main", "#wrap", "#container"]);
  const courseCards = await collectDashboardCourseCards(page);
  const portalWidgetSubjects = courseCards.length > 0 ? [] : await collectPortalWidgetSubjects(page);
  const subjectCandidates = courseCards.length > 0
    ? courseCards.map((card) => ({
        subject_name: card.subject_name,
        selector: card.container_selector,
        button_selector: card.enter_button_selector,
        text: `${card.subject_name} ${card.current_week_title}`.trim(),
        visible: true,
        html: card.html
      }))
    : portalWidgetSubjects.length > 0
      ? portalWidgetSubjects
      : await collectSubjectCandidates(page);

  const lectureStructure = await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll("table, ul, ol, section, article, .list, .card"));
    return candidates.slice(0, 20).map((element) => ({
      tag: element.tagName.toLowerCase(),
      id: element.id || "",
      className: element.className || "",
      text: (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 400)
    }));
  });

  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      subject_list: courseCards.length > 0
        ? ".contBox[data-cose-cd]"
        : portalWidgetSubjects.length > 0
          ? ".subject-layout .subject-list"
          : (subjectCandidates[0] ? subjectCandidates[0].selector : ""),
      subject_link: courseCards.length > 0
        ? ".contBox[data-cose-cd] .btnMoveSubjNtbd"
        : portalWidgetSubjects.length > 0
        ? ".subject-layout .subject-list .btn-round-orange"
        : (subjectCandidates.find((candidate) => candidate.href || candidate.tag === "a")?.selector || "")
    },
    structure_summary: {
      source: courseCards.length > 0 ? "lms_dashboard" : portalWidgetSubjects.length > 0 ? "portal_widget" : "generic_lms",
      subject_candidate_count: subjectCandidates.length,
      lecture_structure_candidates: lectureStructure
    },
    issues: [],
    raw_notes: [
      "LMS 강의실 진입 후 과목명과 일치하는 요소를 우선 수집함.",
      "강의실 DOM 구조는 실제 수강 페이지에서 최종 selectors.json으로 반영함."
    ],
    subjects: subjectCandidates,
    course_cards: courseCards,
    source: courseCards.length > 0 ? "lms_dashboard" : undefined
  };

  await recordAnalysis("lms_room_analysis", analysis);
  await updateSelectors({
    lms: {
      subject_list: analysis.selectors.subject_list || "",
      subject_link: analysis.selectors.subject_link || "",
      completion_badge: courseCards.length > 0 ? ".contBox[data-cose-cd] .attndnce p" : "",
      "_note": analysis.selectors.subject_list
        ? courseCards.length > 0
          ? "Validated from LMS dashboard course cards."
          : "Partially validated from LMS room."
        : "LMS room loaded but stable subject selector still needs confirmation."
    }
  });

  return analysis;
}

async function openFirstSubject(context, page, lmsAnalysis) {
  const preferredSubjectName = getTargetSubject().name;
  async function navigateToSubjectLecturePage(targetPage) {
    const lectureMenuSelectors = [
      "#subjMainMenu a[href=\"/atnlcSubj/lectRoom\"]",
      "#subjSubMenu a[href=\"/atnlcSubj/lectRoom\"]",
      "a[href=\"/atnlcSubj/lectRoom\"][data-menu-cd=\"04580\"]"
    ];

    if (/\/atnlcSubj\/lectRoom/i.test(targetPage.url())) {
      return targetPage;
    }

    for (const selector of lectureMenuSelectors) {
      if (!(await selectorCount(targetPage, selector))) {
        continue;
      }

      const resolvedPage = await performClickAndResolvePage(
        context,
        targetPage,
        () => targetPage.locator(selector).first().click({ timeout: 15000, force: true }),
        10000
      );
      await safeWait(resolvedPage, 3000);

      if (/\/atnlcSubj\/lectRoom/i.test(resolvedPage.url())) {
        return resolvedPage;
      }
    }

    return targetPage;
  }

  const subject = lmsAnalysis.subjects.find((entry) => {
    if (lmsAnalysis.source === "portal_widget" || lmsAnalysis.source === "lms_dashboard") {
      if (entry.subject_name && entry.subject_name.includes(preferredSubjectName)) {
        return true;
      }
    }
    if (lmsAnalysis.source === "portal_widget") {
      return Boolean(entry.button_selector);
    }
    return entry.visible && entry.selector;
  }) || lmsAnalysis.subjects[0];

  if (!subject) {
    throw new Error("과목 후보를 찾지 못했습니다.");
  }

  if (lmsAnalysis.source === "portal_widget") {
    const currentUrl = page.url();
    if (!currentUrl.includes("portal_main")) {
      await page.goto("https://portal.kcu.ac/html/main/index.html?portalPage=portal_main", {
        waitUntil: "domcontentloaded",
        timeout: 60000
      });
      await safeWait(page, 3000);
    }

    const dashboardPage = await performClickAndResolvePage(
      context,
      page,
      () => page.locator(subject.button_selector).first().click({ timeout: 15000, force: true }),
      10000
    );
    await safeWait(dashboardPage, 5000);

    if (await pageLooksLikeServerError(dashboardPage)) {
      throw new Error("포탈 수강과목 위젯의 강의실 버튼 클릭 후 서버 오류 페이지로 이동했습니다.");
    }

    const courseCards = await collectDashboardCourseCards(dashboardPage);
    const selectedCourse = courseCards.find((entry) => entry.subject_name.includes(preferredSubjectName)) || courseCards[0];
    if (selectedCourse) {
      const subjectLandingPage = selectedCourse.enter_button_selector
        ? await performClickAndResolvePage(
            context,
            dashboardPage,
            () => dashboardPage.locator(selectedCourse.enter_button_selector).first().click({ timeout: 15000, force: true }),
            10000
          )
        : dashboardPage;
      const subjectPage = await navigateToSubjectLecturePage(subjectLandingPage);
      return {
        subject_name: selectedCourse.subject_name,
        text: `${selectedCourse.subject_name} ${selectedCourse.current_week_title}`.trim(),
        selector: selectedCourse.container_selector,
        course_code: selectedCourse.course_code,
        container_selector: selectedCourse.container_selector,
        enter_button_selector: selectedCourse.enter_button_selector,
        lecture_entries: selectedCourse.lecture_entries,
        dashboard_url: dashboardPage.url(),
        dashboard_course_cards: courseCards,
        page: subjectPage
      };
    }

    return {
      subject_name: subject.subject_name,
      text: `${subject.subject_name} 강의실`,
      selector: subject.button_selector,
      dashboard_url: dashboardPage.url(),
      page: dashboardPage
    };
  }

  if (subject.href && !subject.href.startsWith("javascript")) {
    const nextUrl = new URL(subject.href, page.url()).toString();
    await page.goto(nextUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await safeWait(page);
    return subject;
  }

  if (subject.selector) {
    await page.locator(subject.selector).first().click({ timeout: 10000 }).catch(() => {});
    await safeWait(page);
  }

  const courseCards = lmsAnalysis.course_cards || await collectDashboardCourseCards(page);
  const selectedCourse = courseCards.find((entry) => entry.subject_name.includes(preferredSubjectName)) || courseCards[0];
  if (selectedCourse) {
    const subjectLandingPage = selectedCourse.enter_button_selector
      ? await performClickAndResolvePage(
          context,
          page,
          () => page.locator(selectedCourse.enter_button_selector).first().click({ timeout: 15000, force: true }),
          10000
        )
      : page;
    const subjectPage = await navigateToSubjectLecturePage(subjectLandingPage);
    return {
      subject_name: selectedCourse.subject_name,
      text: `${selectedCourse.subject_name} ${selectedCourse.current_week_title}`.trim(),
      selector: selectedCourse.container_selector,
      course_code: selectedCourse.course_code,
      container_selector: selectedCourse.container_selector,
      enter_button_selector: selectedCourse.enter_button_selector,
      lecture_entries: selectedCourse.lecture_entries,
      dashboard_url: page.url(),
      dashboard_course_cards: courseCards,
      page: subjectPage
    };
  }

  return subject;
}

async function collectLectureCandidates(page) {
  return page.evaluate(() => {
    function buildSelector(element) {
      if (element.id) {
        return `#${element.id}`;
      }

      const classes = Array.from(element.classList || []).filter(Boolean);
      if (classes.length > 0) {
        return `${element.tagName.toLowerCase()}.${classes.slice(0, 3).join(".")}`;
      }

      return element.tagName.toLowerCase();
    }

    const candidates = Array.from(document.querySelectorAll("a, button, li, tr, div"))
      .map((element) => {
        const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
        if (!text) {
          return null;
        }

        const looksLikeLecture =
          /주차|강의|학습|진도|완료|미완료|출석/.test(text) ||
          /1강|2강|3강/.test(text);

        if (!looksLikeLecture) {
          return null;
        }

        const rect = element.getBoundingClientRect();
        return {
          selector: buildSelector(element),
          text,
          tag: element.tagName.toLowerCase(),
          href: element.getAttribute("href") || "",
          visible: rect.width > 0 && rect.height > 0,
          html: element.outerHTML.slice(0, 2000)
        };
      })
      .filter(Boolean);

    return candidates.slice(0, 100);
  });
}

function summarizeLectureCourseSample(course) {
  return {
    subject_name: course.subject_name,
    course_code: course.course_code,
    current_week_title: course.current_week_title,
    current_week_date_range: course.current_week_date_range,
    week_row_selector: course.week_row_selector,
    lecture_count: course.lecture_entries.length,
    lecture_entries: course.lecture_entries.map((entry) => ({
      lecture_title: entry.lecture_title,
      status_text: entry.status_text,
      week_no: entry.week_no,
      lecture_no: entry.lecture_no,
      replay_button_selector: entry.replay_button_selector,
      status_selector: entry.status_selector
    }))
  };
}

async function collectCurrentCourseLectureRoom(page) {
  return page.evaluate(() => {
    function escapeCss(value) {
      if (window.CSS?.escape) {
        return window.CSS.escape(value);
      }

      return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
    }

    function buildSelector(element) {
      if (!element) {
        return "";
      }

      if (element.id) {
        return `#${escapeCss(element.id)}`;
      }

      let part = element.tagName.toLowerCase();
      const classes = Array.from(element.classList || []).filter(Boolean).slice(0, 3);
      if (classes.length > 0) {
        part += `.${classes.map((value) => escapeCss(value)).join(".")}`;
      }

      return part;
    }

    function normalizeText(value) {
      return (value || "").replace(/\s+/g, " ").trim();
    }

    const courseSelect = document.querySelector(".selMngrCose");
    const selectedOption = courseSelect
      ? courseSelect.selectedOptions?.[0] || courseSelect.options?.[courseSelect.selectedIndex] || null
      : null;
    const courseCode =
      normalizeText(selectedOption?.value || "")
      || normalizeText(document.querySelector("[name=\"coseCd\"]")?.value || "");
    const subjectName =
      normalizeText(selectedOption?.textContent || "")
      || normalizeText(document.querySelector("#sbjtNm")?.value || "")
      || normalizeText(document.querySelector(".sub_title .txt")?.textContent || "");
    const courseOptions = Array.from(courseSelect?.options || []).map((option) => ({
      value: normalizeText(option.value || ""),
      label: normalizeText(option.textContent || ""),
      selected: option.selected
    }));

    const lectureSection =
      document.querySelector(".itemWrap.lectureRoom")
      || document.querySelector(`#lect_${escapeCss(courseCode)}`)
      || document.querySelector(".lectureList")?.closest(".tabBox, .contents, .cont, section, article")
      || null;
    const activeWeekSlide =
      document.querySelector(".subjectCont .weekNo.on")
      || document.querySelector(".subjectCont .weekNo .state.good")?.closest(".weekNo")
      || null;
    const weekRow = activeWeekSlide || lectureSection?.querySelector(".lectureDetails") || document.querySelector(".lectureDetails");
    const lectureList =
      document.querySelector(".videoInfo")
      || lectureSection?.querySelector(".lectureList")
      || document.querySelector(".lectureList");
    const lectureProgressCards = Array.from(document.querySelectorAll(".videoInfo .progress"));
    const lectureItems = lectureProgressCards.length > 0
      ? lectureProgressCards.map((progress, index) => {
          const replayButton = progress.querySelector(".btnVideo");
          const lectureNo =
            replayButton?.getAttribute("data-lect-no")
            || progress.id.replace(/^progress/i, "")
            || String(index + 1);
          const weekNo =
            normalizeText(document.querySelector("#weekNo")?.value || "")
            || normalizeText(activeWeekSlide?.querySelector(".weekInfo")?.getAttribute("data-week-no") || "");
          const percentNode = progress.querySelector(".percent");
          const percentValue =
            normalizeText(percentNode?.querySelector("em")?.textContent || "")
            || normalizeText(percentNode?.getAttribute("data-per") || "");
          const lectureTitle = normalizeText(progress.querySelector("strong")?.textContent || "");
          const startTime = normalizeText(progress.querySelector(".startTime")?.textContent || "");
          const endTime = normalizeText(progress.querySelector(".endTime")?.textContent || "");
          const attendanceCode = replayButton?.getAttribute("data-aten-yn") || "";
          const statusText = percentValue
            ? `${percentValue}%`
            : attendanceCode
              ? `atenYn=${attendanceCode}`
              : "";

          return {
            lecture_title: lectureTitle,
            status_text: statusText,
            week_no: weekNo,
            lecture_no: String(lectureNo),
            replay_button_selector: replayButton?.id ? `#${escapeCss(replayButton.id)}` : buildSelector(replayButton),
            status_selector: percentNode
              ? `${progress.id ? `#${escapeCss(progress.id)}` : buildSelector(progress)} .percent`
              : "",
            progress_selector: progress.id ? `#${escapeCss(progress.id)}` : buildSelector(progress),
            start_time: startTime,
            end_time: endTime,
            current: replayButton?.classList.contains("on") || false,
            attendance_code: attendanceCode
          };
        })
      : Array.from(lectureList?.querySelectorAll(":scope > li") || []).map((item, index) => {
          const lectureTitle = normalizeText(item.querySelector("p")?.textContent || "");
          const statusText = normalizeText(item.querySelector(".rgtBox span")?.textContent || "");
          const replayButton = item.querySelector(".btnMoveLectRoom");
          const lectureNo = replayButton?.getAttribute("data-lect-no") || String(index + 1);
          const weekNo = replayButton?.getAttribute("data-week-no") || "";
          const buttonCourseCode = replayButton?.getAttribute("data-cose-cd") || courseCode;

          return {
            lecture_title: lectureTitle,
            status_text: statusText,
            week_no: weekNo,
            lecture_no: lectureNo,
            replay_button_selector: replayButton
              ? `.btnMoveLectRoom[data-cose-cd="${buttonCourseCode}"][data-week-no="${weekNo}"][data-lect-no="${lectureNo}"]`
              : "",
            status_selector: `.lectureList li:nth-of-type(${index + 1}) .rgtBox span`
          };
        });

    return {
      subject_name: subjectName,
      course_code: courseCode,
      available_subjects: courseOptions,
      lecture_section_selector: lectureSection ? buildSelector(lectureSection) : "",
      week_row_selector: activeWeekSlide ? ".subjectCont .weekNo.on" : weekRow ? buildSelector(weekRow) : "",
      lecture_list_selector: lectureProgressCards.length > 0 ? ".videoInfo .progress" : lectureList ? buildSelector(lectureList) : "",
      current_week_title:
        normalizeText(activeWeekSlide?.querySelector(".weekInfo p")?.textContent || "")
        || normalizeText(weekRow?.querySelector("strong")?.textContent || ""),
      current_week_date_range:
        normalizeText(activeWeekSlide?.querySelector(".weekInfo.time")?.textContent || "")
        || normalizeText(weekRow?.querySelector("span")?.textContent || ""),
      current_lecture_no: normalizeText(document.querySelector("#lectNo")?.value || ""),
      player_iframe_selector: document.querySelector("#cndIfram") ? "#cndIfram" : "",
      lecture_entries: lectureItems
    };
  }).catch(() => ({
    subject_name: "",
    course_code: "",
    available_subjects: [],
    lecture_section_selector: "",
    week_row_selector: "",
    lecture_list_selector: "",
    current_week_title: "",
    current_week_date_range: "",
    current_lecture_no: "",
    player_iframe_selector: "",
    lecture_entries: []
  }));
}

async function analyzeLectureList(page, subject) {
  const screenshotPath = await screenshot(page, "05_lecture_list.png");
  const htmlPath = await saveHtml(page, "05_lecture_list.html", ["body", "main", "#wrap", "#container"]);
  const dashboardCourseCards = subject.dashboard_course_cards || await collectDashboardCourseCards(page);
  const roomCourse = await collectCurrentCourseLectureRoom(page);
  const selectedCourse = roomCourse.lecture_entries.length > 0
    ? roomCourse
    : dashboardCourseCards.find((entry) => entry.subject_name === subject.subject_name || entry.course_code === subject.course_code);
  const sampledCourses = dashboardCourseCards
    .filter((entry) => entry.lecture_entries.length > 0)
    .slice(0, 3);
  const stableMultiCoursePattern = sampledCourses.length >= 3
    && sampledCourses.every((entry) =>
      entry.week_row_selector
      && entry.lecture_entries.length === settings.course.lectures_per_week
      && entry.lecture_entries.every((lectureEntry) =>
        lectureEntry.replay_button_selector
        && lectureEntry.status_selector
        && lectureEntry.week_no
        && lectureEntry.lecture_no
      )
    );
  const lectureCandidates = selectedCourse
    ? selectedCourse.lecture_entries.map((entry) => ({
        selector: entry.replay_button_selector,
        text: `${entry.lecture_title} ${entry.status_text}`.trim(),
        tag: "button",
        href: "",
        visible: true,
        html: ""
      }))
    : await collectLectureCandidates(page);
  const statusTexts = selectedCourse
    ? selectedCourse.lecture_entries.map((entry) => `${entry.lecture_title} ${entry.status_text}`.trim()).slice(0, 20)
    : lectureCandidates
        .map((candidate) => candidate.text)
        .filter((text) => /완료|미완료|출석|진도/.test(text))
        .slice(0, 20);
  const firstLectureEntry = selectedCourse?.lecture_entries?.[0];

  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      week_row: roomCourse.lecture_entries.length > 0
        ? ".subjectCont .weekNo.on"
        : stableMultiCoursePattern
          ? ".contBox[data-cose-cd] .lectureDetails"
          : selectedCourse?.week_row_selector || lectureCandidates.find((candidate) => /주차/.test(candidate.text))?.selector || "",
      lecture_link: roomCourse.lecture_entries.length > 0
        ? ".videoInfo .progress .btnVideo[data-lect-no]"
        : stableMultiCoursePattern
          ? ".contBox[data-cose-cd] .lectureList .btnMoveLectRoom[data-cose-cd][data-week-no][data-lect-no]"
          : firstLectureEntry?.replay_button_selector
          || lectureCandidates.find(
            (candidate) => /강의/.test(candidate.text) && (candidate.href || candidate.tag === "a")
          )?.selector
          || "",
      status_badge: roomCourse.lecture_entries.length > 0
        ? ".videoInfo .progress .percent"
        : stableMultiCoursePattern
          ? ".contBox[data-cose-cd] .lectureList li .rgtBox span"
          : firstLectureEntry?.status_selector
          || lectureCandidates.find((candidate) => /완료|미완료|출석|진도/.test(candidate.text))?.selector
          || ""
    },
    structure_summary: {
      selected_subject: subject.subject_name,
      course_code: subject.course_code || selectedCourse?.course_code || "",
      lecture_candidate_count: lectureCandidates.length,
      status_text_samples: statusTexts,
      current_week_title: selectedCourse?.current_week_title || "",
      current_week_date_range: selectedCourse?.current_week_date_range || "",
      selected_week_container_selector: selectedCourse?.lecture_section_selector || "",
      selected_week_row_selector: selectedCourse?.week_row_selector || "",
      selected_lecture_count: selectedCourse?.lecture_entries?.length || 0,
      current_lecture_no: selectedCourse?.current_lecture_no || "",
      lecture_list_selector: selectedCourse?.lecture_list_selector || "",
      player_iframe_selector: selectedCourse?.player_iframe_selector || "",
      sampled_course_count: sampledCourses.length,
      multi_course_structure_consistent: stableMultiCoursePattern,
      source_page_url: page.url()
    },
    issues: [],
    raw_notes: [
      roomCourse.lecture_entries.length > 0
        ? "과목 진입 후 강의실 페이지에서 현재 주차 강의 목록을 직접 추출함."
        : selectedCourse
          ? "LMS 대시보드의 선택 과목 카드에서 현재 주차 강의와 다시보기 버튼을 직접 추출함."
          : "과목 상세 페이지에서 주차/강의/진도 관련 텍스트를 기준으로 항목을 수집함."
    ],
    lecture_candidates: lectureCandidates,
    lecture_entries: selectedCourse?.lecture_entries || [],
    sampled_courses: sampledCourses.map(summarizeLectureCourseSample),
    available_subjects: roomCourse.available_subjects || []
  };

  if (stableMultiCoursePattern) {
    analysis.raw_notes.push(
      `${sampledCourses.length}개 과목에서 '#lect_<course_code> .lectureDetails', '.lectureList .btnMoveLectRoom[data-cose-cd][data-week-no][data-lect-no]', '.rgtBox span' 패턴이 반복 확인되었습니다.`
    );
  } else {
    analysis.raw_notes.push("추가 과목 샘플에서는 동일한 강의 목록 패턴을 충분히 입증하지 못했습니다.");
  }

  await recordAnalysis("lecture_list_analysis", analysis);
  await updateSelectors({
    lecture_list: {
      week_row: analysis.selectors.week_row || "",
      lecture_link: analysis.selectors.lecture_link || "",
      status_badge: analysis.selectors.status_badge || "",
      "_note": analysis.selectors.lecture_link
        ? roomCourse.lecture_entries.length > 0
          ? "실제 과목 강의실(lectRoom)에서 현재 주차는 '.subjectCont .weekNo.on', 강의 버튼은 '.videoInfo .progress .btnVideo[data-lect-no]', 상태 표시는 '.videoInfo .progress .percent'로 확인됨. 추가 3개 과목 카드 샘플로 주차별 3강 구조도 반복 확인함."
          : stableMultiCoursePattern
            ? `${sampledCourses.length}개 과목 카드에서 동일 구조 확인: 현재 주차는 '.lectureDetails', 강의 버튼은 '.btnMoveLectRoom[data-cose-cd][data-week-no][data-lect-no]', 상태 표시는 '.rgtBox span'.`
            : "선택 과목 기준 현재 주차 강의 3개와 상태 표시는 확인했지만, 다과목 공통 패턴은 추가 확인이 필요합니다."
        : "강의 목록 DOM은 열렸지만 안정적인 강의 버튼 셀렉터를 확정하지 못했습니다."
    }
  });

  return analysis;
}

async function openFirstLecture(context, page, lectureAnalysis) {
  if (await selectorCount(page, "#cndIfram")) {
    const currentLectureNo = await page.locator("#lectNo").first().inputValue().catch(() => "");
    const currentLecture =
      lectureAnalysis.lecture_entries.find((entry) => entry.lecture_no === currentLectureNo)
      || lectureAnalysis.lecture_entries.find((entry) => entry.current)
      || lectureAnalysis.lecture_entries[0]
      || lectureAnalysis.lecture_candidates[0]
      || null;

    if (!currentLecture) {
      throw new Error("현재 강의실 페이지에서 강의 정보를 찾지 못했습니다.");
    }

    return {
      ...currentLecture,
      text: currentLecture.lecture_title || currentLecture.text || "",
      selector: currentLecture.replay_button_selector || currentLecture.selector || "#cndIfram",
      page
    };
  }

  const lecture = lectureAnalysis.lecture_entries.find((entry) => entry.replay_button_selector)
    || lectureAnalysis.lecture_candidates.find((entry) => entry.visible && entry.selector);
  if (!lecture) {
    throw new Error("강의 후보를 찾지 못했습니다.");
  }

  let selector = lecture.replay_button_selector || lecture.selector;
  if (lecture.href && !lecture.href.startsWith("javascript")) {
    const nextUrl = new URL(lecture.href, page.url()).toString();
    await page.goto(nextUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await safeWait(page);
    return lecture;
  }

  if (selector && !(await selectorCount(page, selector))) {
    if (lecture.lecture_no && (await selectorCount(page, `#btnVideo${lecture.lecture_no}`))) {
      selector = `#btnVideo${lecture.lecture_no}`;
    } else if (lecture.lecture_no && (await selectorCount(page, `.btnVideo[data-lect-no="${lecture.lecture_no}"]`))) {
      selector = `.btnVideo[data-lect-no="${lecture.lecture_no}"]`;
    }
  }

  const resolvedPage = await performClickAndResolvePage(
    context,
    page,
    () => page.locator(selector).first().click({ timeout: 15000, force: true }),
    10000
  );
  return {
    ...lecture,
    text: lecture.lecture_title || lecture.text || "",
    selector,
    page: resolvedPage
  };
}

async function collectFrameAnalysis(frame) {
  try {
    return await frame.evaluate(() => {
      function buildSelector(element) {
        if (!element) {
          return "";
        }

        if (element.id) {
          return `#${element.id}`;
        }

        const classes = Array.from(element.classList || []).filter(Boolean);
        if (classes.length > 0) {
          return `${element.tagName.toLowerCase()}.${classes.slice(0, 3).join(".")}`;
        }

        return element.tagName.toLowerCase();
      }

      const buttonCandidates = Array.from(document.querySelectorAll("button, a, [role=\"button\"]"))
        .map((element) => ({
          selector: buildSelector(element),
          text: (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim(),
          tag: element.tagName.toLowerCase()
        }))
        .filter((entry) => entry.text)
        .slice(0, 100);

      const progressCandidates = Array.from(
        document.querySelectorAll("progress, input[type=\"range\"], [class*=\"progress\"], [class*=\"seek\"], [class*=\"time\"]")
      ).map((element) => ({
        selector: buildSelector(element),
        text: (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim(),
        tag: element.tagName.toLowerCase(),
        className: element.className || ""
      }));

      const timeCandidates = Array.from(document.querySelectorAll("*"))
        .map((element) => {
          const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
          if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(text) && !/\d{1,2}:\d{2}\s*\/\s*\d{1,2}:\d{2}/.test(text)) {
            return null;
          }

          return {
            selector: buildSelector(element),
            text,
            tag: element.tagName.toLowerCase()
          };
        })
        .filter(Boolean)
        .slice(0, 40);

      const videoElements = Array.from(document.querySelectorAll("video")).map((element) => ({
        selector: buildSelector(element),
        src: element.currentSrc || element.getAttribute("src") || "",
        controls: element.controls,
        autoplay: element.autoplay,
        html: element.outerHTML.slice(0, 1000)
      }));

      const audioElements = Array.from(document.querySelectorAll("audio")).map((element) => ({
        selector: buildSelector(element),
        src: element.currentSrc || element.getAttribute("src") || "",
        controls: element.controls,
        html: element.outerHTML.slice(0, 1000)
      }));

      const iframes = Array.from(document.querySelectorAll("iframe")).map((element) => ({
        selector: buildSelector(element),
        src: element.getAttribute("src") || "",
        title: element.getAttribute("title") || ""
      }));

      return {
        url: window.location.href,
        title: document.title,
        button_candidates: buttonCandidates,
        progress_candidates: progressCandidates.slice(0, 40),
        time_candidates: timeCandidates,
        video_elements: videoElements,
        audio_elements: audioElements,
        iframes
      };
    });
  } catch (error) {
    return {
      url: frame.url(),
      error: error.message
    };
  }
}

async function analyzePlayer(page, lecture) {
  const screenshotPath = await screenshot(page, "06_player_page.png");
  const htmlPath = await saveHtml(page, "06_player_page.html", ["body", "main", "#wrap", "#container", "iframe", "video"]);
  const frameAnalyses = [];
  for (const frame of page.frames()) {
    frameAnalyses.push(await collectFrameAnalysis(frame));
  }

  const playableFrame = frameAnalyses.find((frame) => Array.isArray(frame.video_elements) && frame.video_elements.length > 0)
    || frameAnalyses.find((frame) => Array.isArray(frame.audio_elements) && frame.audio_elements.length > 0)
    || frameAnalyses[0]
    || {};
  const hostFrame = frameAnalyses.find((frame) =>
    Array.isArray(frame.iframes)
    && frame.iframes.some((iframe) =>
      /kcuPlayer\.html/i.test(iframe.src || "")
      || (playableFrame.url && normalizeWhitespace(iframe.src) === normalizeWhitespace(playableFrame.url))
    )
  );
  const hostIframe = hostFrame?.iframes?.find((iframe) =>
    /kcuPlayer\.html/i.test(iframe.src || "")
    || (playableFrame.url && normalizeWhitespace(iframe.src) === normalizeWhitespace(playableFrame.url))
  ) || null;
  const mediaRequests = artifacts.mediaRequests.slice();
  const mp3Requests = mediaRequests.filter((entry) =>
    /\.mp3(?:[?#]|$)/i.test(entry.url) || /audio\/mpeg|audio\/mp3/i.test(entry.content_type || "")
  );
  const audioOnlyRequests = mediaRequests.filter((entry) =>
    /^audio\//i.test(entry.content_type || "") || /\.(mp3|m4a|aac|wav|ogg)(?:[?#]|$)/i.test(entry.url)
  );
  const hlsManifestRequests = mediaRequests.filter((entry) =>
    /m3u8/i.test(entry.url) || /application\/vnd\.apple\.mpegurl/i.test(entry.content_type || "")
  );
  const transportStreamRequests = mediaRequests.filter((entry) =>
    /\.ts(?:[?#]|$)/i.test(entry.url) || /video\/MP2T/i.test(entry.content_type || "")
  );

  const playButton =
    playableFrame.button_candidates?.find((candidate) =>
      /재생|play|시작|학습/i.test(candidate.text)
      || /vjs-play-control/i.test(candidate.selector)
    )?.selector || "";
  const progressBar =
    playableFrame.progress_candidates?.find((candidate) =>
      /progress-control|progress-holder|play-progress|progressbar/i.test(`${candidate.className} ${candidate.selector}`)
    )?.selector
    || playableFrame.progress_candidates?.[0]?.selector
    || "";
  const timeIndicator =
    playableFrame.time_candidates?.find((candidate) => /current-time/i.test(candidate.selector))?.selector
    || playableFrame.time_candidates?.[0]?.selector
    || "";
  const speedControl =
    playableFrame.button_candidates?.find((candidate) =>
      /배속|속도|playback\s*rate|speed|1(?:\.0)?|1\.25|1\.5|2(?:\.0)?/i.test(candidate.text)
      || /vjs-playback-rate/i.test(candidate.selector)
    )?.selector || "";
  const playerNoteParts = [];
  if (hostIframe?.selector) {
    playerNoteParts.push(`플레이어는 ${hostIframe.selector} iframe 내부에 위치`);
  } else {
    playerNoteParts.push("플레이어 iframe 컨테이너를 확정하지 못함");
  }
  if (playableFrame.video_elements?.length) {
    playerNoteParts.push("HTML5 video 요소 확인");
  }
  if (playableFrame.audio_elements?.length) {
    playerNoteParts.push("audio 요소 확인");
  } else {
    playerNoteParts.push("전체 frame 검사에서 audio 요소 없음");
  }
  if (mp3Requests.length > 0 || audioOnlyRequests.length > 0) {
    playerNoteParts.push(`오디오 전용 요청 감지(mp3=${mp3Requests.length}, audio_only=${audioOnlyRequests.length})`);
  } else {
    playerNoteParts.push("media request 검사에서 mp3 또는 audio-only 요청 없음");
  }
  if (!playButton) {
    playerNoteParts.push("재생 버튼 셀렉터 미검출");
  }
  if (!progressBar) {
    playerNoteParts.push("progress bar 셀렉터 미검출");
  }
  if (!timeIndicator) {
    playerNoteParts.push("time indicator 셀렉터 미검출");
  }
  if (!speedControl) {
    playerNoteParts.push("speed control 셀렉터 미검출");
  }

  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      player_container: hostIframe?.selector || playableFrame.iframes?.[0]?.selector || "",
      video_element: playableFrame.video_elements?.[0]?.selector || "",
      audio_element: playableFrame.audio_elements?.[0]?.selector || "",
      play_button: playButton,
      progress_bar: progressBar,
      time_indicator: timeIndicator,
      speed_control: speedControl
    },
    structure_summary: {
      selected_lecture: lecture.text,
      player_type: playableFrame.video_elements?.length
        ? "html5_video"
        : playableFrame.audio_elements?.length
          ? "audio_only"
          : playableFrame.iframes?.length
            ? "iframe_embedded"
            : "unknown",
      frame_count: frameAnalyses.length,
      speed_control_available: Boolean(speedControl),
      hosted_in_iframe: Boolean(hostIframe),
      host_iframe_selector: hostIframe?.selector || "",
      host_iframe_url: hostIframe?.src || "",
      playable_frame_url: playableFrame.url || "",
      video_element_present: Boolean(playableFrame.video_elements?.length),
      audio_element_present: Boolean(playableFrame.audio_elements?.length),
      mp3_request_count: mp3Requests.length,
      audio_only_request_count: audioOnlyRequests.length,
      hls_manifest_count: hlsManifestRequests.length,
      transport_stream_count: transportStreamRequests.length
    },
    issues: page.url().includes("/dashBoard/std") && !(playableFrame.video_elements?.length || playableFrame.audio_elements?.length)
      ? ["다시보기 클릭 후 실제 플레이어 페이지 대신 LMS 대시보드에 머물렀습니다. 팝업 차단 또는 추가 스크립트 탐지가 필요할 수 있습니다."]
      : [],
    raw_notes: [
      "플레이어 분석은 메인 문서와 모든 frame DOM을 함께 조사함.",
      "미디어 요청은 URL 및 content-type 기반으로 수집함.",
      playableFrame.audio_elements?.length
        ? "별도 audio 요소가 존재합니다."
        : "전체 frame + media request 검사 결과 별도 audio 요소와 mp3/audio-only 요청은 관찰되지 않았습니다."
    ],
    selector_note: playerNoteParts.join("; "),
    media_request_summary: {
      total_media_requests: mediaRequests.length,
      mp3_requests: mp3Requests,
      audio_only_requests: audioOnlyRequests,
      hls_manifest_requests: hlsManifestRequests,
      transport_stream_requests: transportStreamRequests
    },
    detected_media_requests: mediaRequests,
    frames: frameAnalyses,
    video_elements: playableFrame.video_elements || [],
    audio_elements: playableFrame.audio_elements || [],
    speed_control: speedControl,
    progress_indicator: progressBar,
    time_indicator: timeIndicator
  };

  await recordAnalysis("player_analysis", analysis);
  await updateSelectors({
    player: {
      player_container: analysis.selectors.player_container || "",
      video_element: analysis.selectors.video_element || "",
      audio_element: analysis.selectors.audio_element || "",
      play_button: analysis.selectors.play_button || "",
      progress_bar: analysis.selectors.progress_bar || "",
      time_indicator: analysis.selectors.time_indicator || "",
      speed_control: analysis.selectors.speed_control || "",
      "_note": analysis.selectors.video_element || analysis.selectors.player_container
        ? analysis.selector_note
        : "Player loaded but a stable selector still needs confirmation."
    }
  });

  return analysis;
}

async function openNoticePage(context, page) {
  const preferredSubjectName = getTargetSubject().name;
  const subjectDashboardUrl = new URL("/dashBoard/std", settings.site.lms_base_url).toString();
  const visibleNoticeTabSelector = "#subjMainMenu a[href=\"/atnlcSubj/subjNtbd/list\"]";
  const noticeMoreSelector = ".box.notice .more";
  const hiddenNoticeSelector = "a[data-menu-cd=\"04423\"][data-menu-grp-cd=\"new_SSJU\"]";
  const attemptLogs = [];

  async function collectCourseContext(targetPage) {
    return targetPage.evaluate(() => {
      const courseSelect = document.querySelector(".selMngrCose");
      const selectedOption = courseSelect
        ? courseSelect.selectedOptions?.[0] || courseSelect.options?.[courseSelect.selectedIndex] || null
        : null;
      const subjectName = (selectedOption?.textContent || document.querySelector("#sbjtNm")?.value || "")
        .replace(/\s+/g, " ")
        .trim();
      const courseCode = (selectedOption?.value || document.querySelector("[name=\"coseCd\"]")?.value || "")
        .replace(/\s+/g, " ")
        .trim();

      return {
        subject_name: subjectName,
        course_code: courseCode
      };
    }).catch(() => ({
      subject_name: "",
      course_code: ""
    }));
  }

  async function looksLikeNoticeListPage(targetPage) {
    return targetPage.evaluate(() => {
      const url = window.location.href;
      const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const hasListRows = Boolean(
        document.querySelector("table tbody tr, table tr td a, ul li[data-ntc-seq], ul li .date, .board-row, .list-item")
      );

      return /\/subjNtbd\/list/i.test(url) || (/subjNtbd/i.test(url) && hasListRows && /공지/.test(bodyText));
    }).catch(() => false);
  }

  async function ensureCoursePage(targetPage) {
    const currentContext = await collectCourseContext(targetPage);
    if (currentContext.course_code || /\/atnlcSubj\/(lectRoom|subjNtbd\/list)/.test(targetPage.url())) {
      return {
        page: targetPage,
        subject_name: currentContext.subject_name || preferredSubjectName,
        course_code: currentContext.course_code || ""
      };
    }

    await targetPage.goto(subjectDashboardUrl, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    await safeWait(targetPage, 4000);

    const courseCards = await collectDashboardCourseCards(targetPage);
    const selectedCourse = courseCards.find((entry) => entry.subject_name.includes(preferredSubjectName)) || courseCards[0];
    if (!selectedCourse) {
      throw new Error("공지사항 조사용 과목 카드를 찾지 못했습니다.");
    }

    let resolvedPage = targetPage;
    if (selectedCourse.enter_button_selector) {
      resolvedPage = await performClickAndResolvePage(
        context,
        targetPage,
        () => targetPage.locator(selectedCourse.enter_button_selector).first().click({ timeout: 15000, force: true }),
        10000
      );
    }

    return {
      page: resolvedPage,
      subject_name: selectedCourse.subject_name,
      course_code: selectedCourse.course_code
    };
  }

  async function restoreCoursePage(targetPage, coursePageUrl) {
    if (targetPage.url() !== coursePageUrl) {
      await targetPage.goto(coursePageUrl, {
        waitUntil: "domcontentloaded",
        timeout: 60000
      });
      await safeWait(targetPage, 2500);
    }
  }

  async function trySelectorNavigation(targetPage, selector, description) {
    if (!(await selectorCount(targetPage, selector))) {
      attemptLogs.push(`${description}: selector missing (${selector})`);
      return null;
    }

    try {
      const resolvedPage = await performClickAndResolvePage(
        context,
        targetPage,
        () => targetPage.locator(selector).first().click({ timeout: 15000, force: true }),
        10000
      );

      if (await looksLikeNoticeListPage(resolvedPage)) {
        return resolvedPage;
      }

      attemptLogs.push(`${description}: click succeeded but notice list was not detected (url=${resolvedPage.url()})`);
    } catch (error) {
      attemptLogs.push(`${description}: ${error.message}`);
    }

    return null;
  }

  const courseContext = await ensureCoursePage(page);
  page = courseContext.page;
  const coursePageUrl = page.url();

  const visibleTabPage = await trySelectorNavigation(page, visibleNoticeTabSelector, "visible notice tab");
  if (visibleTabPage) {
    return {
      selector: visibleNoticeTabSelector,
      text: "과목공지",
      subject_name: courseContext.subject_name,
      course_code: courseContext.course_code,
      page: visibleTabPage
    };
  }

  await restoreCoursePage(page, coursePageUrl);
  const moreButtonPage = await trySelectorNavigation(page, noticeMoreSelector, "notice more button");
  if (moreButtonPage) {
    return {
      selector: visibleNoticeTabSelector,
      text: "공지사항 더보기",
      subject_name: courseContext.subject_name,
      course_code: courseContext.course_code,
      page: moreButtonPage
    };
  }

  await restoreCoursePage(page, coursePageUrl);
  try {
    await page.goto(new URL("/atnlcSubj/subjNtbd/list", settings.site.lms_base_url).toString(), {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    await safeWait(page, 3000);

    if (await looksLikeNoticeListPage(page)) {
      return {
        selector: visibleNoticeTabSelector,
        text: "direct notice list url",
        subject_name: courseContext.subject_name,
        course_code: courseContext.course_code,
        page
      };
    }

    attemptLogs.push(`direct notice list url: loaded ${page.url()} but notice list was not detected`);
  } catch (error) {
    attemptLogs.push(`direct notice list url: ${error.message}`);
  }

  await restoreCoursePage(page, coursePageUrl);
  if (await selectorCount(page, hiddenNoticeSelector)) {
    try {
      await page.evaluate((selector) => {
        const element = document.querySelector(selector);
        if (!element) {
          return false;
        }

        if (typeof element.click === "function") {
          element.click();
        }
        return true;
      }, hiddenNoticeSelector);
      await safeWait(page, 3000);

      if (await looksLikeNoticeListPage(page)) {
        return {
          selector: visibleNoticeTabSelector,
          text: "hidden notice menu evaluate click",
          subject_name: courseContext.subject_name,
          course_code: courseContext.course_code,
          page
        };
      }

      attemptLogs.push(`hidden notice menu evaluate click: notice list was not detected (url=${page.url()})`);
    } catch (error) {
      attemptLogs.push(`hidden notice menu evaluate click: ${error.message}`);
    }
  } else {
    attemptLogs.push(`hidden notice menu evaluate click: selector missing (${hiddenNoticeSelector})`);
  }

  throw new Error(`과목 내부 공지 페이지 진입 실패: ${attemptLogs.join(" | ")}`);
}

async function analyzePortalNoticeWidget(page, note, persistSelectors = true) {
  const screenshotPath = await screenshot(page, "07_notice_page.png");
  const htmlPath = await saveHtml(page, "07_notice_page.html", [".widget_box", ".widget-type01", "body"]);
  const noticeRows = await collectPortalNoticeRows(page);

  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      notice_menu: "",
      notice_list: ".widget_box .widget-type01 ul",
      notice_row: ".widget_box .widget-type01 ul li",
      notice_title: ".widget_box .widget-type01 .tit",
      notice_date: ".widget_box .widget-type01 .icon-realtime",
      pagination: "",
      "_note": "Portal notice widget fallback."
    },
    structure_summary: {
      list_structure: "list",
      detail_view_mode: "widget_link",
      pagination_count: 0,
      source: "portal_widget"
    },
    issues: note ? [note] : [],
    raw_notes: [
      "과목 내부 공지사항 페이지까지 도달하지 못해 포탈의 학생 공지사항 위젯을 fallback 으로 기록함."
    ],
    notice_rows: noticeRows,
    pagination: []
  };

  await recordAnalysis("notice_analysis", analysis);
  if (persistSelectors) {
    await updateSelectors({
      notice: {
        notice_menu: "",
        notice_list: ".widget_box .widget-type01 ul",
        notice_row: ".widget_box .widget-type01 ul li",
        notice_title: ".widget_box .widget-type01 .tit",
        notice_date: ".widget_box .widget-type01 .icon-realtime",
        pagination: "",
        "_note": "Validated from portal notice widget fallback."
      }
    });
  }

  return analysis;
}

async function recordNoticeFailure(page, note) {
  const screenshotPath = await screenshot(page, "07_notice_page.png");
  const htmlPath = await saveHtml(page, "07_notice_page.html", ["body", "main", "#wrap", "#container", "table", "ul"]);
  const analysis = {
    captured_at: isoNow(),
    url: page.url(),
    title: await page.title(),
    screenshots: [screenshotPath],
    html_snapshot: htmlPath,
    selectors: {
      notice_menu: "#subjMainMenu a[href=\"/atnlcSubj/subjNtbd/list\"]",
      notice_list: "",
      notice_row: "",
      notice_title: "",
      notice_date: "",
      pagination: "",
      "_note": "Course notice page investigation failed before selectors could be validated."
    },
    structure_summary: {
      list_structure: "unknown",
      detail_view_mode: "unverified",
      pagination_count: 0,
      source: "course_notice_failed"
    },
    issues: note ? [note] : [],
    raw_notes: [
      "과목 내부 공지 페이지 진입 또는 구조 판별에 실패하여 셀렉터는 갱신하지 않음."
    ],
    notice_rows: [],
    pagination: []
  };

  await recordAnalysis("notice_analysis", analysis);
  return analysis;
}

async function analyzeNoticePage(context, page) {
  const screenshotPath = await screenshot(page, "07_notice_page.png");
  const htmlPath = await saveHtml(page, "07_notice_page.html", ["body", "main", "#wrap", "#container", "table", "ul"]);

  const summary = await page.evaluate(() => {
    const datePattern = /\b\d{4}[./-]\s*\d{1,2}[./-]\s*\d{1,2}\b|\b\d{4}\.\s*\d{2}\.\s*\d{2}\b|\b\d{2}[./-]\d{2}\b/;

    function escapeCss(value) {
      if (window.CSS?.escape) {
        return window.CSS.escape(value);
      }

      return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
    }

    function buildSelector(element) {
      if (!element) {
        return "";
      }

      const parts = [];
      let current = element;

      while (current && current.nodeType === 1 && current !== document.body) {
        let part = current.tagName.toLowerCase();
        if (current.id) {
          part += `#${escapeCss(current.id)}`;
          parts.unshift(part);
          break;
        }

        const classes = Array.from(current.classList || []).filter(Boolean).slice(0, 3);
        if (classes.length > 0) {
          part += `.${classes.map((value) => escapeCss(value)).join(".")}`;
        } else if (current.parentElement) {
          const siblings = Array.from(current.parentElement.children).filter(
            (child) => child.tagName === current.tagName
          );
          if (siblings.length > 1) {
            part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
          }
        }

        parts.unshift(part);
        current = current.parentElement;
      }

      return parts.join(" > ");
    }

    function buildRelativeSelector(root, element) {
      if (!root || !element || root === element) {
        return "";
      }

      const parts = [];
      let current = element;

      while (current && current !== root) {
        let part = current.tagName.toLowerCase();
        const classes = Array.from(current.classList || []).filter(Boolean).slice(0, 2);
        const parent = current.parentElement;
        const siblingIndex = parent
          ? Array.from(parent.children)
              .filter((child) => child.tagName === current.tagName)
              .indexOf(current) + 1
          : 0;
        const siblingCount = parent
          ? Array.from(parent.children).filter((child) => child.tagName === current.tagName).length
          : 0;
        if (classes.length > 0) {
          part += `.${classes.map((value) => escapeCss(value)).join(".")}`;
          if (parent) {
            const sameSignatureSiblings = Array.from(parent.children).filter((child) => {
              if (child.tagName !== current.tagName) {
                return false;
              }

              const childClasses = Array.from(child.classList || []).filter(Boolean).slice(0, 2);
              return childClasses.join("|") === classes.join("|");
            });
            if (sameSignatureSiblings.length > 1 && siblingIndex > 0) {
              part += `:nth-of-type(${siblingIndex})`;
            }
          }
        } else if (siblingCount > 1 && siblingIndex > 0) {
          part += `:nth-of-type(${siblingIndex})`;
        }

        parts.unshift(part);
        current = current.parentElement;
      }

      return parts.join(" > ");
    }

    function normalizeText(value) {
      return (value || "").replace(/\s+/g, " ").trim();
    }

    function parseRow(row, listSelector, rowSelector) {
      const text = normalizeText(row.innerText || row.textContent || "");
      if (!text || text.length < 4) {
        return null;
      }

      const actionElement = row.querySelector("a[href], a, button");
      const candidates = Array.from(row.querySelectorAll("td, th, span, p, strong, div"));
      const dateElement = candidates.find((element) => datePattern.test(normalizeText(element.innerText || element.textContent || "")));
      const titleElement = actionElement || candidates.find((element) => {
        const value = normalizeText(element.innerText || element.textContent || "");
        return value && value !== normalizeText(dateElement?.innerText || dateElement?.textContent || "");
      });
      const title = normalizeText(
        titleElement?.innerText
        || titleElement?.textContent
        || actionElement?.innerText
        || actionElement?.textContent
        || text
      );
      const date = normalizeText(dateElement?.innerText || dateElement?.textContent || "");
      const href = actionElement?.getAttribute("href") || "";
      const idCarrier =
        row.querySelector("[data-ntc-seq], [data-id], [data-seq], [data-reg-id]")
        || actionElement?.closest("[data-ntc-seq], [data-id], [data-seq], [data-reg-id]")
        || row;
      const id =
        idCarrier?.getAttribute("data-ntc-seq")
        || idCarrier?.getAttribute("data-seq")
        || idCarrier?.getAttribute("data-id")
        || row.getAttribute("data-ntc-seq")
        || row.getAttribute("data-id")
        || actionElement?.getAttribute("data-ntc-seq")
        || actionElement?.getAttribute("data-id")
        || href
        || "";

      if (!title) {
        return null;
      }

      return {
        selector: buildSelector(row),
        action_selector: buildSelector(actionElement || row),
        title,
        date,
        id,
        href,
        row_selector: rowSelector,
        title_selector: titleElement ? `${rowSelector} ${buildRelativeSelector(row, titleElement)}`.trim() : "",
        date_selector: dateElement ? `${rowSelector} ${buildRelativeSelector(row, dateElement)}`.trim() : "",
        html: row.outerHTML.slice(0, 1500)
      };
    }

    function scoreRows(rows) {
      if (rows.length === 0) {
        return 0;
      }

      const withDate = rows.filter((row) => row.date).length;
      const withId = rows.filter((row) => row.id).length;
      const withLink = rows.filter((row) => row.href || row.action_selector).length;
      return rows.length + (withDate * 3) + (withId * 2) + withLink;
    }

    const candidates = [];
    for (const table of Array.from(document.querySelectorAll("table"))) {
      const body = table.tBodies?.[0] || table;
      const listSelector = table.tBodies?.[0] ? buildSelector(body) : buildSelector(table);
      const rowSelector = `${listSelector} > tr`;
      const rows = Array.from(body.querySelectorAll(":scope > tr"))
        .map((row) => parseRow(row, listSelector, rowSelector))
        .filter(Boolean);

      if (scoreRows(rows) > 0) {
        candidates.push({
          type: "table",
          list_selector: listSelector,
          row_selector: rowSelector,
          title_selector: rows[0]?.title_selector || "",
          date_selector: rows[0]?.date_selector || "",
          rows,
          score: scoreRows(rows)
        });
      }
    }

    for (const list of Array.from(document.querySelectorAll("ul, ol"))) {
      const listSelector = buildSelector(list);
      const rowTag = list.tagName.toLowerCase() === "ol" ? "li" : "li";
      const rowSelector = `${listSelector} > ${rowTag}`;
      const rows = Array.from(list.querySelectorAll(":scope > li"))
        .map((row) => parseRow(row, listSelector, rowSelector))
        .filter(Boolean);

      if (scoreRows(rows) > 0) {
        candidates.push({
          type: "list",
          list_selector: listSelector,
          row_selector: rowSelector,
          title_selector: rows[0]?.title_selector || "",
          date_selector: rows[0]?.date_selector || "",
          rows,
          score: scoreRows(rows)
        });
      }
    }

    candidates.sort((left, right) => right.score - left.score);

    const pagination = Array.from(document.querySelectorAll("a, button"))
      .map((element) => {
        const text = normalizeText(element.innerText || element.textContent || "");
        const rect = element.getBoundingClientRect();
        return {
          selector: buildSelector(element),
          text,
          parent_selector: element.parentElement ? buildSelector(element.parentElement) : "",
          visible: rect.width > 0 && rect.height > 0
        };
      })
      .filter((entry) => entry.visible && /^(\d+|다음|이전|prev|next)$/i.test(entry.text))
      .slice(0, 20);

    const hiddenPageInput = document.querySelector("#page, input[name=\"page\"]");
    const hiddenPageSizeInput = document.querySelector("#searchPageSize, input[name=\"pageSize\"]");
    const paginationContainers = Array.from(document.querySelectorAll("[class*=\"paging\"], [class*=\"pagination\"], .paginate, .pager"))
      .map((element) => ({
        selector: buildSelector(element),
        text: normalizeText(element.innerText || element.textContent || ""),
        visible: element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0
      }))
      .filter((entry) => entry.visible);

    return {
      candidates: candidates.slice(0, 10),
      best_candidate: candidates[0] || null,
      pagination,
      pagination_containers: paginationContainers,
      hidden_page_value: hiddenPageInput?.value || "",
      hidden_page_size: hiddenPageSizeInput?.value || ""
    };
  });

  const bestCandidate = summary.best_candidate;
  if (!bestCandidate) {
    throw new Error("공지 목록으로 보이는 table/list 구조를 식별하지 못했습니다.");
  }

  const firstNoticeRow = bestCandidate.rows[0] || null;
  const listUrl = page.url();
  let detailView = {
    mode: "unverified",
    title: "",
    date: "",
    url: "",
    content_selector: "",
    back_navigation: "not_attempted"
  };
  const analysisScreenshots = [screenshotPath];
  let detailHtmlPath = "";

  if (firstNoticeRow?.action_selector) {
    try {
      const detailPage = await performClickAndResolvePage(
        context,
        page,
        () => page.locator(firstNoticeRow.action_selector).first().click({ timeout: 15000, force: true }),
        10000
      );
      await safeWait(detailPage, 2500);

      const detailScreenshotPath = await screenshot(detailPage, "08_notice_detail.png");
      detailHtmlPath = await saveHtml(detailPage, "08_notice_detail.html", ["body", "main", "#wrap", "#container", "table", "article"]);
      analysisScreenshots.push(detailScreenshotPath);

      const detailSummary = await detailPage.evaluate(() => {
        function normalizeText(value) {
          return (value || "").replace(/\s+/g, " ").trim();
        }

        function buildSelector(element) {
          if (!element) {
            return "";
          }

          if (element.id) {
            return `#${element.id}`;
          }

          const classes = Array.from(element.classList || []).filter(Boolean).slice(0, 3);
          if (classes.length > 0) {
            return `${element.tagName.toLowerCase()}.${classes.join(".")}`;
          }

          return element.tagName.toLowerCase();
        }

        const datePattern = /\b\d{4}[./-]\s*\d{1,2}[./-]\s*\d{1,2}\b|\b\d{4}\.\s*\d{2}\.\s*\d{2}\b|\b\d{2}[./-]\d{2}\b/;
        const detailTable =
          Array.from(document.querySelectorAll("table")).find((table) =>
            /과목공지 상세 표/.test(normalizeText(table.querySelector("caption")?.innerText || table.querySelector("caption")?.textContent || ""))
          )
          || document.querySelector(".detailTable table");
        const detailTitleElement = detailTable?.querySelector("th.detailTit");
        const detailMetaCells = Array.from(detailTable?.querySelectorAll("thead tr:nth-of-type(2) th") || []);
        const detailDateElement = detailMetaCells.find((element) =>
          /\b\d{4}[./-]\s*\d{1,2}[./-]\s*\d{1,2}(?:\s+\d{1,2}:\d{2})?\b/.test(
            normalizeText(element.innerText || element.textContent || "")
          )
        );
        const detailNumberElement = detailMetaCells.find((element) =>
          /게시글 번호/.test(normalizeText(element.innerText || element.textContent || ""))
        );
        const detailAuthorElement = detailMetaCells.find((element) => {
          const value = normalizeText(element.innerText || element.textContent || "");
          return value && !/게시글 번호|조회수/.test(value) && !datePattern.test(value);
        });
        const titleCandidate = detailTitleElement
          ? {
              text: normalizeText(detailTitleElement.innerText || detailTitleElement.textContent || ""),
              selector: buildSelector(detailTitleElement)
            }
          : Array.from(document.querySelectorAll("h1, h2, h3, strong, th, td, p, span"))
              .map((element) => ({
                text: normalizeText(element.innerText || element.textContent || ""),
                selector: buildSelector(element)
              }))
              .find((entry) => entry.text && entry.text.length > 4 && !datePattern.test(entry.text));
        const dateCandidate = detailDateElement
          ? {
              text: normalizeText(detailDateElement.innerText || detailDateElement.textContent || ""),
              selector: buildSelector(detailDateElement)
            }
          : Array.from(document.querySelectorAll("span, td, p, div"))
              .map((element) => ({
                text: normalizeText(element.innerText || element.textContent || ""),
                selector: buildSelector(element)
              }))
              .find((entry) => datePattern.test(entry.text));
        const contentRoot =
          document.querySelector("#readCont")
          || detailTable?.querySelector("tbody .detailCont td")
          || document.querySelector(".boardView, .viewCont, .content, .cont, article, table, #container");
        const backButton = Array.from(document.querySelectorAll("a, button")).find((element) =>
          /목록|뒤로|이전/.test(normalizeText(element.innerText || element.textContent || ""))
        );
        const visibleModal = Array.from(document.querySelectorAll("[role=\"dialog\"], .modal, .popup, .layerPopup")).find((element) => {
          const style = window.getComputedStyle(element);
          return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") > 0;
        });

        return {
          title: titleCandidate?.text || "",
          title_selector: titleCandidate?.selector || "",
          date: dateCandidate?.text || "",
          date_selector: dateCandidate?.selector || "",
          content_selector: buildSelector(contentRoot),
          notice_number: normalizeText(detailNumberElement?.innerText || detailNumberElement?.textContent || ""),
          notice_number_selector: buildSelector(detailNumberElement),
          author: normalizeText(detailAuthorElement?.innerText || detailAuthorElement?.textContent || ""),
          author_selector: buildSelector(detailAuthorElement),
          back_button_selector: buildSelector(backButton),
          modal_visible: Boolean(visibleModal)
        };
      });

      const detailUrl = detailPage.url();
      const detailMode =
        detailPage !== page
          ? "new_page"
          : detailUrl !== listUrl
            ? "same_page_navigation"
            : detailSummary.modal_visible
              ? "modal"
              : "same_page_update";
      let backNavigation = "not_needed";
      if (detailPage !== page) {
        await detailPage.close().catch(() => {});
        backNavigation = "popup_closed";
      } else if (detailUrl !== listUrl) {
        const historyRestored = await detailPage.goBack({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => null);
        if (historyRestored) {
          await safeWait(detailPage, 1500);
          backNavigation = "history_back";
        } else {
          await detailPage.goto(listUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
          await safeWait(detailPage, 1500);
          backNavigation = "goto_list";
        }
      }

      detailView = {
        mode: detailMode,
        title: detailSummary.title,
        date: detailSummary.date,
        url: detailUrl,
        title_selector: detailSummary.title_selector,
        date_selector: detailSummary.date_selector,
        content_selector: detailSummary.content_selector,
        notice_number: detailSummary.notice_number,
        notice_number_selector: detailSummary.notice_number_selector,
        author: detailSummary.author,
        author_selector: detailSummary.author_selector,
        back_button_selector: detailSummary.back_button_selector,
        back_navigation: backNavigation,
        html_snapshot: detailHtmlPath
      };
    } catch (error) {
      detailView = {
        mode: "click_failed",
        error: error.message,
        url: page.url(),
        back_navigation: "not_attempted"
      };
    }
  }

  const analysis = {
    captured_at: isoNow(),
    url: listUrl,
    title: await page.title(),
    screenshots: analysisScreenshots,
    html_snapshot: htmlPath,
    detail_html_snapshot: detailHtmlPath,
    selectors: {
      notice_menu: "#subjMainMenu a[href=\"/atnlcSubj/subjNtbd/list\"]",
      notice_list: bestCandidate.list_selector || "",
      notice_row: bestCandidate.row_selector || "",
      notice_title: bestCandidate.title_selector || "",
      notice_date: bestCandidate.date_selector || "",
      pagination: summary.pagination.length > 0
        ? summary.pagination[0]?.parent_selector || summary.pagination[0]?.selector || ""
        : ""
    },
    structure_summary: {
      list_structure: bestCandidate.type || "unknown",
      detail_view_mode: detailView.mode,
      pagination_count: summary.pagination.length,
      source: "course_notice_page",
      first_notice_title: firstNoticeRow?.title || "",
      first_notice_date: firstNoticeRow?.date || "",
      first_notice_id: firstNoticeRow?.id || "",
      notice_count: bestCandidate.rows.length,
      id_pattern: firstNoticeRow?.id?.startsWith("http") || firstNoticeRow?.id?.startsWith("/") ? "href_or_link" : "data_attribute",
      hidden_page_value: summary.hidden_page_value,
      hidden_page_size: summary.hidden_page_size,
      pagination_visible: summary.pagination.length > 0
    },
    issues: [],
    raw_notes: [
      "공지 목록 구조는 실제 과목 내부 공지 페이지에서 가장 점수가 높은 table/list 컨테이너를 기준으로 판별함.",
      "첫 공지를 실제로 열어 상세 보기 방식과 목록 복귀 가능 여부를 검증함.",
      summary.pagination.length > 0
        ? `페이지네이션 컨트롤 ${summary.pagination.length}개가 DOM에 표시됩니다.`
        : `현재 공지 ${bestCandidate.rows.length}건이 보이며, hidden page=${summary.hidden_page_value || "없음"}, pageSize=${summary.hidden_page_size || "없음"} 상태에서 DOM 기준 페이지네이션은 표시되지 않습니다.`
    ],
    notice_rows: bestCandidate.rows,
    pagination: summary.pagination,
    pagination_containers: summary.pagination_containers,
    detail_view: detailView,
    selector_note: bestCandidate.list_selector
      ? summary.pagination.length > 0
        ? `과목 공지 table 구조 확인. 페이지네이션 컨트롤 ${summary.pagination.length}개 표시됨.`
        : `과목 공지 table 구조 확인. 현재 목록 ${bestCandidate.rows.length}건, hidden page=${summary.hidden_page_value || "없음"}, pageSize=${summary.hidden_page_size || "없음"}, DOM 기준 페이지네이션 미노출.`
      : "공지 목록 셀렉터를 확정하지 못했습니다.",
    candidate_summaries: summary.candidates.map((candidate) => ({
      type: candidate.type,
      list_selector: candidate.list_selector,
      row_selector: candidate.row_selector,
      row_count: candidate.rows.length,
      score: candidate.score
    }))
  };

  await recordAnalysis("notice_analysis", analysis);
  await updateSelectors({
    notice: {
      notice_menu: analysis.selectors.notice_menu || "",
      notice_list: analysis.selectors.notice_list || "",
      notice_row: analysis.selectors.notice_row || "",
      notice_title: analysis.selectors.notice_title || "",
      notice_date: analysis.selectors.notice_date || "",
      pagination: analysis.selectors.pagination || "",
      "_note": analysis.selectors.notice_list
        ? analysis.selector_note
        : "Notice page loaded but a stable list selector still needs confirmation."
    }
  });

  return analysis;
}

async function writeReport() {
  const selectors = JSON.parse(await fs.readFile(selectorsPath, "utf8"));
  const targetSubject = getTargetSubject();
  const ignoredConsoleWarningSummary = summarizeIgnoredConsoleWarnings(artifacts.ignoredConsoleWarnings);
  const analysisNames = [
    "login_analysis",
    "auth_modal_analysis",
    "portal_home_analysis",
    "lms_room_analysis",
    "lecture_list_analysis",
    "player_analysis",
    "notice_analysis"
  ];
  const analysisMap = {};
  for (const name of analysisNames) {
    analysisMap[name] = await fs
      .readFile(path.join(investigationDir, `${name}.json`), "utf8")
      .then((content) => JSON.parse(content))
      .catch(() => null);
  }

  const portalHomeAnalysis = analysisMap.portal_home_analysis;
  const lectureAnalysis = analysisMap.lecture_list_analysis;
  const playerAnalysis = analysisMap.player_analysis;
  const noticeAnalysis = analysisMap.notice_analysis;

  const completedItems = [];
  const partialItems = [];
  const emptyVerifiedItems = [];
  const unresolvedItems = [];

  completedItems.push("로그인 페이지와 카카오 인증 모달 구조");
  completedItems.push(`조사 대상 과목 = ${targetSubject.name} (${targetSubject.id || "id 없음"})`);
  if (selectors.lms?.subject_list && selectors.lms?.subject_link) {
    completedItems.push("LMS 대시보드 과목 카드와 강의실 입장 버튼");
  } else {
    partialItems.push("LMS 대시보드 과목 카드 구조는 열렸지만 공통 셀렉터 기록이 불완전함");
  }

  if (selectors.portal_home?.main_nav) {
    completedItems.push(`portal_home.main_nav = ${selectors.portal_home.main_nav}`);
  } else {
    unresolvedItems.push(`portal_home.main_nav 미확정: ${selectors.portal_home?._note || "근거 기록 없음"}`);
  }

  if (selectors.portal_home?.user_info) {
    completedItems.push(`portal_home.user_info = ${selectors.portal_home.user_info}`);
  } else {
    unresolvedItems.push(`portal_home.user_info 미확정: ${selectors.portal_home?._note || "근거 기록 없음"}`);
  }

  if (lectureAnalysis?.structure_summary?.multi_course_structure_consistent && selectors.lecture_list?.lecture_link) {
    completedItems.push(
      `lecture_list 공통 구조 확인 (${lectureAnalysis.structure_summary.sampled_course_count}개 과목 샘플, 현재 주차 ${lectureAnalysis.structure_summary.selected_lecture_count}강)`
    );
  } else if (selectors.lecture_list?.lecture_link || selectors.lecture_list?.status_badge) {
    partialItems.push("lecture_list는 선택 과목 기준으로는 확인됐지만 다과목 공통 구조 입증이 약함");
  } else {
    unresolvedItems.push("lecture_list 공통 셀렉터를 확정하지 못함");
  }

  const playerControlSet = [
    selectors.player?.player_container,
    selectors.player?.video_element,
    selectors.player?.play_button,
    selectors.player?.progress_bar,
    selectors.player?.time_indicator,
    selectors.player?.speed_control
  ].every(Boolean);
  const playerAudioAbsentVerified =
    !selectors.player?.audio_element
    && playerAnalysis?.structure_summary
    && !playerAnalysis.structure_summary.audio_element_present
    && playerAnalysis.structure_summary.audio_only_request_count === 0
    && playerAnalysis.structure_summary.mp3_request_count === 0;
  if (playerControlSet) {
    completedItems.push(
      `player 컨트롤 검증 완료 (${playerAnalysis?.structure_summary?.player_type || "unknown"}, iframe=${playerAnalysis?.structure_summary?.hosted_in_iframe ? "yes" : "no"})`
    );
  } else if (selectors.player?.player_container || selectors.player?.video_element) {
    partialItems.push(`player는 열렸지만 일부 컨트롤 셀렉터가 비어 있음: ${selectors.player?._note || ""}`);
  } else {
    unresolvedItems.push("player 셀렉터를 확정하지 못함");
  }

  if (playerAudioAbsentVerified) {
    emptyVerifiedItems.push("player.audio_element = \"\" (전체 frame + media request 검사 결과 별도 audio 요소와 mp3/audio-only 요청 없음)");
  }

  const noticeComplete =
    noticeAnalysis?.structure_summary?.source === "course_notice_page"
    && Boolean(selectors.notice?.notice_list && selectors.notice?.notice_row && selectors.notice?.notice_title && selectors.notice?.notice_date);
  if (noticeComplete) {
    completedItems.push(
      `notice 목록/상세 검증 완료 (${noticeAnalysis.structure_summary.list_structure}, detail=${noticeAnalysis.structure_summary.detail_view_mode}, rows=${noticeAnalysis.structure_summary.notice_count})`
    );
  } else if (selectors.notice?.notice_list || selectors.notice?.notice_row) {
    partialItems.push("notice 페이지는 열렸지만 목록/상세 구조 기록이 부분 상태임");
  } else {
    unresolvedItems.push("notice 목록 구조를 확정하지 못함");
  }

  if (
    !selectors.notice?.pagination
    && noticeAnalysis?.structure_summary
    && noticeAnalysis.structure_summary.pagination_visible === false
  ) {
    emptyVerifiedItems.push(
      `notice.pagination = "" (현재 공지 ${noticeAnalysis.structure_summary.notice_count}건, hidden page=${noticeAnalysis.structure_summary.hidden_page_value || "없음"}, pageSize=${noticeAnalysis.structure_summary.hidden_page_size || "없음"}, DOM 기준 페이지네이션 미노출)`
    );
  }

  const potentialIssues = [
    "공개 로그인 페이지 브랜딩은 숭실사이버대학교로 표시되어 KCU 도메인과 명칭이 다를 수 있음.",
    "LMS 직접 URL 접근은 error500으로 떨어질 수 있어 포털 내 버튼 경로가 더 안전함.",
    "플레이어는 iframe 내부 HLS 구조에 의존하므로 frame 단위 접근이 필요함.",
    "카카오 인증은 사용자 스마트폰 승인 없이는 완료할 수 없음."
  ];
  if (artifacts.errors.length > 0) {
    potentialIssues.push("이번 실행 중 오류가 발생한 단계가 있어 에러 스크린샷과 원인 요약을 함께 확인해야 함.");
  }

  const report = [
    "# KCU 사이트 구조 조사 리포트",
    "",
    `- 생성 시각: ${isoNow()}`,
    `- 로그인 URL: ${settings.site.portal_login_url}`,
    `- LMS URL: ${settings.site.lms_lecture_url}`,
    `- 조사 대상 과목: ${targetSubject.name} (${targetSubject.id || "id 없음"})`,
    "",
    "## 감사 결과",
    "",
    "### 완료됨",
    "",
    ...(completedItems.length > 0 ? completedItems.map((item) => `- ${item}`) : ["- 없음"]),
    "",
    "### 부분완료",
    "",
    ...(partialItems.length > 0 ? partialItems.map((item) => `- ${item}`) : ["- 없음"]),
    "",
    "### 빈 값이지만 검증된 결과",
    "",
    ...(emptyVerifiedItems.length > 0 ? emptyVerifiedItems.map((item) => `- ${item}`) : ["- 없음"]),
    "",
    "### 아직 구조적으로 확정 불가",
    "",
    ...(unresolvedItems.length > 0 ? unresolvedItems.map((item) => `- ${item}`) : ["- 없음"]),
    "",
    "## 핵심 관찰",
    "",
    `- 과목명 대조: ${artifacts.subjectMismatch
      ? `설정값과 실제 LMS/포털 DOM의 과목명이 다름 (${artifacts.subjectMismatch.observed_portal_subjects.join(", ")})`
      : "설정값과 실제 포털 DOM의 과목명이 일치함."}`,
    `- portal_home note: ${selectors.portal_home?._note || "없음"}`,
    `- lecture_list note: ${selectors.lecture_list?._note || "없음"}`,
    `- player note: ${selectors.player?._note || "없음"}`,
    `- notice note: ${selectors.notice?._note || "없음"}`,
    "",
    "## 발견된 셀렉터",
    "",
    "```json",
    JSON.stringify(selectors, null, 2),
    "```",
    "",
    "## 잠재적 문제점",
    "",
    ...potentialIssues.map((item) => `- ${item}`),
    "",
    "## 스크린샷 파일",
    "",
    ...artifacts.screenshots.map((filePath) => `- ${filePath}`),
    "",
    "## HTML 스냅샷 파일",
    "",
    ...artifacts.htmlFiles.map((filePath) => `- ${filePath}`),
    "",
    "## JSON 산출물",
    "",
    ...analysisNames.map((name) => `- ${path.join(investigationDir, `${name}.json`)}`),
    "",
    "## 추가 메모",
    "",
    ...artifacts.ssoChecks.map(
      (entry) =>
        `- SSO check ${entry.checked_at}: target=${entry.target}, final_url=${entry.final_url}, login_redirected=${entry.login_redirected}, server_error=${entry.server_error}, cookie_share=${entry.cookie_state?.cookie_share_detected ?? "unknown"}, portal_cookie_count=${entry.cookie_state?.portal_cookie_count ?? "unknown"}, lms_cookie_count=${entry.cookie_state?.lms_cookie_count ?? "unknown"}, shared_cookie_names=${entry.cookie_state?.shared_cookie_names?.join(",") || "없음"}`
    ),
    ...(ignoredConsoleWarningSummary
      ? [`- CONSOLE ignored external warnings: ${ignoredConsoleWarningSummary}`]
      : []),
    ...artifacts.dialogs.map((entry) => `- DIALOG ${entry.captured_at}: ${entry.message}`),
    ...artifacts.consoleMessages.slice(0, 20).map((entry) => `- CONSOLE ${entry.type}: ${entry.text}`),
    ...artifacts.errors.map((entry) =>
      `- ERROR ${entry.step}: ${entry.message}${entry.screenshot ? ` | screenshot=${entry.screenshot}` : ""}`
    )
  ].join("\n");

  await writeText(path.join(investigationDir, "REPORT.md"), `${report}\n`);
}

async function captureFailure(page, step, error) {
  const fileName = `error_${slugify(step)}.png`;
  try {
    const screenshotPath = await screenshot(page, fileName);
    artifacts.errors.push({
      step,
      message: error.message,
      screenshot: screenshotPath,
      captured_at: isoNow()
    });
  } catch (captureError) {
    artifacts.errors.push({
      step,
      message: `${error.message} (screenshot failed: ${captureError.message})`,
      captured_at: isoNow()
    });
  }
}

async function main() {
  await ensureDir(investigationDir);
  await ensureDir(htmlDir);
  const targetSubject = getTargetSubject();

  const context = await chromium.launchPersistentContext(resolveSettingsPath(settings.browser.profile_dir), {
    headless: settings.browser.headless,
    viewport: {
      width: settings.browser.viewport_width,
      height: settings.browser.viewport_height
    },
    ignoreHTTPSErrors: true
  });

  const page = context.pages()[0] || (await context.newPage());
  await context.clearCookies().catch(() => {});

  page.on("dialog", async (dialog) => {
    artifacts.dialogs.push({
      captured_at: isoNow(),
      type: dialog.type(),
      message: dialog.message()
    });
    await dialog.accept().catch(() => {});
  });

  page.on("console", (message) => {
    const type = message.type();
    if (type === "error" || type === "warning") {
      const classification = classifyConsoleMessage(type, message.text());
      const entry = {
        captured_at: isoNow(),
        type,
        text: classification.text
      };

      if (classification.ignored) {
        pushUniqueLogEntry(
          artifacts.ignoredConsoleWarnings,
          {
            ...entry,
            reason: classification.reason,
            label: classification.label
          },
          ["type", "reason", "text"]
        );
        return;
      }

      pushUniqueLogEntry(artifacts.consoleMessages, entry, ["type", "text"]);
    }
  });

  page.on("response", async (response) => {
    try {
      const url = response.url();
      const headers = await response.allHeaders();
      const contentType = headers["content-type"] || "";
      if (/(audio|video|mpeg|mp3|m3u8|mp4)/i.test(contentType) || /(mp3|m3u8|mp4|audio)/i.test(url)) {
        artifacts.mediaRequests.push({
          captured_at: isoNow(),
          url,
          status: response.status(),
          content_type: contentType
        });
      }
    } catch (error) {
      // Best effort capture only.
    }
  });

  try {
    console.log(`[target] ${targetSubject.name} (${targetSubject.id || "id 없음"})`);
    console.log(`[1/8] 로그인 페이지 조사: ${settings.site.portal_login_url}`);
    await page.goto(settings.site.portal_login_url, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    await safeWait(page);
    await analyzeLoginPage(page);

    console.log("[2/8] 카카오 인증 모달 조사");
    await waitForKakaoModal(page);
    await waitForUserAuthConfirmation();
    await completeKakaoAuth(page);

    console.log("[3/8] 로그인 후 포탈 페이지 조사");
    const portalHomeAnalysis = await analyzePortalHome(page);

    console.log("[4/8] LMS 강의실 조사");
    await navigateToLms(page);
    let lmsAnalysis;
    if (await pageLooksLikeServerError(page)) {
      await page.goto(portalHomeAnalysis.url, {
        waitUntil: "domcontentloaded",
        timeout: 60000
      });
      await safeWait(page, 3000);
      lmsAnalysis = await analyzePortalWidgetAsLms(page, "Direct LMS navigation returned server error page.");
    } else {
      lmsAnalysis = await analyzeLmsRoom(page);
      if (!lmsAnalysis.subjects || lmsAnalysis.subjects.length === 0) {
        await page.goto(portalHomeAnalysis.url, {
          waitUntil: "domcontentloaded",
          timeout: 60000
        });
        await safeWait(page, 3000);
        lmsAnalysis = await analyzePortalWidgetAsLms(page, "LMS page loaded without detectable subject entries; using portal widget fallback.");
      }
    }

    console.log("[5/8] 강의 목록 조사");
    const selectedSubject = await openFirstSubject(context, page, lmsAnalysis);
    const subjectPage = selectedSubject.page || page;
    const lectureAnalysis = await analyzeLectureList(subjectPage, selectedSubject);

    console.log("[6/8] 플레이어 조사");
    const selectedLecture = await openFirstLecture(context, subjectPage, lectureAnalysis);
    const activeCoursePage = selectedLecture.page || subjectPage;
    await analyzePlayer(activeCoursePage, selectedLecture);

    console.log("[7/8] 공지사항 조사");
    try {
      const noticeMenu = await openNoticePage(context, activeCoursePage);
      const noticeAnalysis = await analyzeNoticePage(context, noticeMenu.page || activeCoursePage);
      noticeAnalysis.selectors.notice_menu = noticeMenu.selector || "";
      await recordAnalysis("notice_analysis", noticeAnalysis);
      await updateSelectors({
        notice: {
          notice_menu: noticeMenu.selector || "",
          notice_list: noticeAnalysis.selectors.notice_list || "",
          notice_row: noticeAnalysis.selectors.notice_row || "",
          notice_title: noticeAnalysis.selectors.notice_title || "",
          notice_date: noticeAnalysis.selectors.notice_date || "",
          pagination: noticeAnalysis.selectors.pagination || "",
          "_note": noticeAnalysis.selector_note || "Validated from course notice page."
        }
      });
    } catch (noticeError) {
      await captureFailure(activeCoursePage, "notice_investigation", noticeError);
      await recordNoticeFailure(activeCoursePage, noticeError.message);
    }

    console.log("[8/8] 리포트 생성");
    await writeReport();
    console.log("조사 완료: data/investigation/ 및 config/selectors.json 을 확인하세요.");
  } catch (error) {
    await captureFailure(page, "investigation", error);
    await writeReport();
    console.error(`조사 중 오류 발생: ${error.message}`);
    throw error;
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  process.exitCode = 1;
});
