const path = require("path");

const selectors = require(path.join(__dirname, "..", "config", "selectors.json"));

async function countVisible(page, selector) {
  if (!page || !selector || (typeof page.isClosed === "function" && page.isClosed())) {
    return 0;
  }

  const locator = page.locator(selector);
  const count = await locator.count().catch(() => 0);
  let visible = 0;

  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      visible += 1;
    }
  }

  return visible;
}

async function assessSubjectRoomEntry(page) {
  const currentUrl = (() => {
    try {
      return typeof page?.url === "function" ? page.url() : null;
    } catch {
      return null;
    }
  })();

  if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
    return {
      ok: false,
      reason: "page_unavailable",
      currentUrl,
      signals: {
        weekRowVisible: 0,
        lectureRoomMenuVisible: 0,
        noticeMenuVisible: 0,
        materialMenuVisible: 0
      }
    };
  }

  const signals = {
    weekRowVisible: await countVisible(page, selectors.lecture_list?.week_row || ""),
    lectureRoomMenuVisible: await countVisible(page, selectors.lecture_list?.lecture_room_menu || ""),
    noticeMenuVisible: await countVisible(page, selectors.notice?.notice_menu || ""),
    materialMenuVisible: await countVisible(page, selectors.materials?.menu_tab || "")
  };

  const inSubjectRoom = Boolean(
    (currentUrl && currentUrl.includes("/atnlcSubj/"))
    || signals.weekRowVisible > 0
    || signals.lectureRoomMenuVisible > 0
    || signals.noticeMenuVisible > 0
    || signals.materialMenuVisible > 0
  );

  return {
    ok: inSubjectRoom,
    reason: inSubjectRoom ? null : "subject_room_signals_missing",
    currentUrl,
    signals
  };
}

module.exports = {
  assessSubjectRoomEntry
};
