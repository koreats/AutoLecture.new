const fs = require("fs/promises");
const path = require("path");

const { Client } = require("@notionhq/client");

const settings = require(path.join(__dirname, "..", "config", "settings.json"));
const projectRoot = path.resolve(__dirname, "..");
const telegramSendLogPath = path.join(projectRoot, "data", "logs", "telegram_sends.jsonl");
const DEFAULT_NOTION_TIMEOUT_MS = Number(settings.notion?.request_timeout_ms || 120000);
const DEFAULT_NOTION_REQUEST_INTERVAL_MS = Number(settings.notion?.request_interval_ms || 350);

const notion = new Client({
  auth: settings.notion?.integration_token,
  timeoutMs: DEFAULT_NOTION_TIMEOUT_MS,
  retry: {
    maxRetries: Number(settings.notion?.max_retries || 2),
    initialRetryDelayMs: Number(settings.notion?.initial_retry_delay_ms || 1000),
    maxRetryDelayMs: Number(settings.notion?.max_retry_delay_ms || 60000)
  }
});

function ensureDeadline(deadlineAt, label = "Notion upload") {
  if (!deadlineAt) {
    return;
  }
  if (Date.now() > deadlineAt) {
    throw new Error(`${label} timed out`);
  }
}

async function waitForRequestInterval() {
  if (DEFAULT_NOTION_REQUEST_INTERVAL_MS <= 0) {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, DEFAULT_NOTION_REQUEST_INTERVAL_MS));
}

async function notionRequest(label, handler, options = {}) {
  ensureDeadline(options.deadlineAt, label);
  const result = await handler();
  await waitForRequestInterval();
  ensureDeadline(options.deadlineAt, label);
  return result;
}

function getRootPageId() {
  const pageId = settings.notion?.notes_root_page_id;
  if (!pageId) {
    throw new Error("Notion notes_root_page_id is missing in config/settings.json");
  }
  return pageId;
}

function getNoticesRootPageId() {
  const pageId = settings.notion?.notices_page_id;
  if (!pageId) {
    throw new Error("Notion notices_page_id is missing in config/settings.json");
  }
  return pageId;
}

function getMaterialsConfig() {
  return settings.materials || {};
}

const schedulerReportPageTitle = "📊 스케줄러 실행 리포트";

function toTitleProperty(title) {
  return {
    title: {
      title: [
        {
          type: "text",
          text: {
            content: String(title)
          }
        }
      ]
    }
  };
}

function chunk(array, size) {
  const chunks = [];
  for (let index = 0; index < array.length; index += size) {
    chunks.push(array.slice(index, index + size));
  }
  return chunks;
}

async function appendTelegramSendLog({ type, messageId, ok }) {
  const entry = {
    timestamp: new Date().toISOString(),
    type: String(type),
    message_id: messageId ?? null,
    ok: Boolean(ok)
  };

  await fs.mkdir(path.dirname(telegramSendLogPath), { recursive: true });
  await fs.appendFile(telegramSendLogPath, `${JSON.stringify(entry)}\n`, "utf8");
  return entry;
}

async function sendNotionUploadCompleteTelegram(message, options = {}) {
  const telegram = require(path.join(__dirname, "telegram_handler.js"));
  const result = await telegram.send(message, options);
  await appendTelegramSendLog({
    type: "notion_upload_complete",
    messageId: result?.message_id,
    ok: result?.ok ?? true
  });
  return result;
}

async function listAllChildren(blockId, options = {}) {
  const results = [];
  let cursor;

  do {
    const response = await notionRequest("Notion block children list", () => notion.blocks.children.list({
      block_id: blockId,
      start_cursor: cursor,
      page_size: 100
    }), options);
    results.push(...response.results);
    cursor = response.has_more ? response.next_cursor : undefined;
  } while (cursor);

  return results;
}

async function findChildPageByTitle(parentPageId, title, options = {}) {
  const children = await listAllChildren(parentPageId, options);
  return children.find((child) => child.type === "child_page" && child.child_page?.title === title) || null;
}

async function ensureChildPage(parentPageId, title, options = {}) {
  const existing = await findChildPageByTitle(parentPageId, title, options);
  if (existing) {
    const page = await notionRequest("Notion page retrieve", () => notion.pages.retrieve({ page_id: existing.id }), options);
    return {
      id: existing.id,
      url: page.url || null,
      title,
      created: false
    };
  }

  const page = await notionRequest("Notion page create", () => notion.pages.create({
    parent: {
      page_id: parentPageId
    },
    properties: toTitleProperty(title)
  }), options);

  return {
    id: page.id,
    url: page.url,
    title,
    created: true
  };
}

async function archiveAllChildren(pageId, options = {}) {
  const children = await listAllChildren(pageId, options);
  for (const child of children) {
    await notionRequest("Notion block delete", () => notion.blocks.delete({ block_id: child.id }), options);
  }
}

async function findToggleBlockByTitle(parentBlockId, title, options = {}) {
  const children = await listAllChildren(parentBlockId, options);
  return children.find((child) => {
    if (child.type !== "toggle") {
      return false;
    }
    const richText = child.toggle?.rich_text || [];
    const text = richText.map((entry) => entry.plain_text || entry.text?.content || "").join("").trim();
    return text === title;
  }) || null;
}

async function ensureToggleBlock(parentBlockId, title, options = {}) {
  const existing = await findToggleBlockByTitle(parentBlockId, title, options);
  if (existing) {
    return {
      id: existing.id,
      title,
      created: false
    };
  }

  const response = await notionRequest("Notion toggle append", () => notion.blocks.children.append({
    block_id: parentBlockId,
    children: [
      {
        object: "block",
        type: "toggle",
        toggle: {
          rich_text: parseInline(title),
          color: "default"
        }
      }
    ]
  }), options);

  const block = response.results[0];
  return {
    id: block.id,
    title,
    created: true
  };
}

async function getPageUrl(pageId, options = {}) {
  const page = await notionRequest("Notion page retrieve", () => notion.pages.retrieve({ page_id: pageId }), options);
  return page.url || null;
}

function makeRichText(content, annotations = {}) {
  return {
    type: "text",
    text: {
      content: String(content)
    },
    annotations: {
      bold: false,
      italic: false,
      strikethrough: false,
      underline: false,
      code: false,
      color: "default",
      ...annotations
    }
  };
}

function makeLinkedRichText(content, url, annotations = {}) {
  return {
    type: "text",
    text: {
      content: String(content),
      link: url ? { url: String(url) } : null
    },
    annotations: {
      bold: false,
      italic: false,
      strikethrough: false,
      underline: false,
      code: false,
      color: "default",
      ...annotations
    }
  };
}

function splitTextContent(content, limit = 2000) {
  const input = String(content);
  if (!input) {
    return [""];
  }

  const chunks = [];
  for (let index = 0; index < input.length; index += limit) {
    chunks.push(input.slice(index, index + limit));
  }
  return chunks;
}

function makeRichTextChunks(content, annotations = {}) {
  return splitTextContent(content).map((chunk) => makeRichText(chunk, annotations));
}

function parseInline(text) {
  const input = String(text || "");
  const result = [];
  const token = /(\*\*[^*]+\*\*)|(\*[^*]+\*)/g;
  let lastIndex = 0;
  let match;

  while ((match = token.exec(input)) !== null) {
    if (match.index > lastIndex) {
      result.push(...makeRichTextChunks(input.slice(lastIndex, match.index)));
    }

    const value = match[0];
    if (value.startsWith("**") && value.endsWith("**")) {
      result.push(...makeRichTextChunks(value.slice(2, -2), { bold: true }));
    } else if (value.startsWith("*") && value.endsWith("*")) {
      result.push(...makeRichTextChunks(value.slice(1, -1), { italic: true }));
    }

    lastIndex = token.lastIndex;
  }

  if (lastIndex < input.length) {
    result.push(...makeRichTextChunks(input.slice(lastIndex)));
  }

  return result.length ? result : [makeRichText("")];
}

function createBlock(type, richText) {
  return {
    object: "block",
    type,
    [type]: {
      rich_text: richText
    }
  };
}

function createTableBlock(rows, hasColumnHeader) {
  const width = Math.max(...rows.map((row) => row.length), 1);
  const normalizedRows = rows.map((row) => {
    const padded = row.slice(0, width);
    while (padded.length < width) {
      padded.push("");
    }
    return padded;
  });

  return {
    object: "block",
    type: "table",
    table: {
      table_width: width,
      has_column_header: hasColumnHeader,
      has_row_header: false,
      children: normalizedRows.map((row) => ({
        object: "block",
        type: "table_row",
        table_row: {
          cells: row.map((cell) => parseInline(cell))
        }
      }))
    }
  };
}

function isTableSeparator(line) {
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(line.trim());
}

function parseTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function markdownToBlocks(markdown) {
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) {
      continue;
    }

    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push(createBlock(`heading_${level}`, parseInline(headingMatch[2])));
      continue;
    }

    if (line.startsWith("> ")) {
      blocks.push(createBlock("quote", parseInline(line.slice(2).trim())));
      continue;
    }

    const bulletMatch = line.match(/^-\s+(.+)$/);
    if (bulletMatch) {
      blocks.push(createBlock("bulleted_list_item", parseInline(bulletMatch[1])));
      continue;
    }

    const numberedMatch = line.match(/^\d+\.\s+(.+)$/);
    if (numberedMatch) {
      blocks.push(createBlock("numbered_list_item", parseInline(numberedMatch[1])));
      continue;
    }

    if (line.includes("|") && line.startsWith("|")) {
      const tableLines = [line];
      let nextIndex = index + 1;
      while (nextIndex < lines.length && lines[nextIndex].trim().startsWith("|")) {
        tableLines.push(lines[nextIndex].trim());
        nextIndex += 1;
      }

      const hasColumnHeader = tableLines.length > 1 && isTableSeparator(tableLines[1]);
      const rowLines = hasColumnHeader
        ? [tableLines[0], ...tableLines.slice(2)]
        : tableLines;
      const rows = rowLines.map(parseTableRow).filter((row) => row.length > 0);
      if (rows.length > 0) {
        blocks.push(createTableBlock(rows, hasColumnHeader));
        index = nextIndex - 1;
        continue;
      }
    }

    const paragraphLines = [line];
    let nextIndex = index + 1;
    while (nextIndex < lines.length) {
      const nextLine = lines[nextIndex].trim();
      if (!nextLine) {
        break;
      }
      if (/^(#{1,3})\s+/.test(nextLine) || /^>\s+/.test(nextLine) || /^-\s+/.test(nextLine) || /^\d+\.\s+/.test(nextLine) || nextLine.startsWith("|")) {
        break;
      }
      paragraphLines.push(nextLine);
      nextIndex += 1;
    }
    blocks.push(createBlock("paragraph", parseInline(paragraphLines.join(" "))));
    index = nextIndex - 1;
  }

  return blocks;
}

async function appendBlocks(pageId, blocks, options = {}) {
  for (const group of chunk(blocks, 100)) {
    await notionRequest("Notion block append", () => notion.blocks.children.append({
      block_id: pageId,
      children: group
    }), options);
  }
}

async function appendSingleBlock(pageId, block) {
  const response = await notion.blocks.children.append({
    block_id: pageId,
    children: [block]
  });
  return response.results[0];
}

async function ensureSubjectPage(subjectName, options = {}) {
  return ensureChildPage(getRootPageId(), subjectName, options);
}

async function ensureNoticeSubjectToggle(subjectName, options = {}) {
  return ensureToggleBlock(getNoticesRootPageId(), subjectName, options);
}

async function ensureWeekPage(subjectPageId, weekNo, options = {}) {
  return ensureChildPage(subjectPageId, `${Number(weekNo)}주차`, options);
}

async function uploadLectureNote(weekPageId, lectureNo, markdownContent, options = {}) {
  const pageTitle = `${Number(lectureNo)}강`;
  const lecturePage = await ensureChildPage(weekPageId, pageTitle, options);
  const blocks = markdownToBlocks(markdownContent);
  await archiveAllChildren(lecturePage.id, options);
  await appendBlocks(lecturePage.id, blocks, options);
  return {
    ...lecturePage,
    blockCount: blocks.length,
    updated: true
  };
}

function createAttachmentBlocks(notice) {
  const attachments = Array.isArray(notice.attachments) ? notice.attachments : [];
  if (!attachments.length) {
    return [];
  }

  const blocks = [createHeadingBlock(3, `첨부파일 (${attachments.length}개)`)];
  for (const attachment of attachments) {
    const fileLabel = `${attachment.original_name || attachment.saved_name || "첨부파일"} (${attachment.file_extension || attachment.mime_type || "미상"})`;
    blocks.push(createBlock("bulleted_list_item", attachment.drive?.url
      ? [makeLinkedRichText(fileLabel, attachment.drive.url)]
      : parseInline(fileLabel)));
    blocks.push(createBlock("paragraph", parseInline(`추출/요약 상태: ${attachment.extraction?.status || "미상"} / ${attachment.summary?.status || "미상"}`)));
    blocks.push(createBlock("paragraph", parseInline(`핵심 요약: ${attachment.summary?.summary || attachment.extraction?.preview || "없음"}`)));
    if (Array.isArray(attachment.summary?.practical_details) && attachment.summary.practical_details.length) {
      for (const detail of attachment.summary.practical_details.slice(0, 4)) {
        blocks.push(createBlock("paragraph", parseInline(`- ${detail}`)));
      }
    }
    if (Array.isArray(attachment.summary?.preserved_points) && attachment.summary.preserved_points.length) {
      blocks.push(createHeadingBlock(4, "원문 보존 정리"));
      for (const point of attachment.summary.preserved_points.slice(0, 12)) {
        blocks.push(createBlock("bulleted_list_item", parseInline(point)));
      }
    }
    if (attachment.summary?.source_excerpt) {
      blocks.push(createHeadingBlock(4, "원문 발췌"));
      for (const paragraph of String(attachment.summary.source_excerpt).split(/\n{2,}/).map((entry) => entry.trim()).filter(Boolean).slice(0, 4)) {
        blocks.push(createBlock("quote", parseInline(paragraph)));
      }
    }
    if (attachment.drive?.url) {
      blocks.push(createBlock("paragraph", [makeRichText("Drive 링크: "), makeLinkedRichText(attachment.drive.url, attachment.drive.url)]));
    } else if (attachment.drive?.status) {
      blocks.push(createBlock("paragraph", parseInline(`Drive 상태: ${attachment.drive.status}${attachment.drive.error ? ` (${attachment.drive.error})` : ""}`)));
    }
  }
  return blocks;
}

async function uploadNoteHierarchy({ subjectName, weekNo, lectureNo, markdownContent, lectureTitle = null, charCount = null, timeoutMs = DEFAULT_NOTION_TIMEOUT_MS }) {
  const deadlineAt = Date.now() + Number(timeoutMs || DEFAULT_NOTION_TIMEOUT_MS);
  const requestOptions = { deadlineAt };
  const subjectPage = await ensureSubjectPage(subjectName, requestOptions);
  const weekPage = await ensureWeekPage(subjectPage.id, weekNo, requestOptions);
  const lecturePage = await uploadLectureNote(weekPage.id, lectureNo, markdownContent, requestOptions);
  return {
    subjectPage,
    weekPage,
    lecturePage,
    lectureInfo: {
      lectureNo: Number(lectureNo),
      lectureTitle: lectureTitle || lecturePage.title,
      charCount: Number(charCount || markdownContent.length || 0),
      lecturePageUrl: lecturePage.url
    }
  };
}

function createNoticeBlocks(notices) {
  const sorted = [...notices].sort((left, right) => {
    const leftDate = new Date(left.date || left.created_at || 0).getTime();
    const rightDate = new Date(right.date || right.created_at || 0).getTime();
    return rightDate - leftDate;
  });

  const blocks = [];
  for (const notice of sorted) {
    if (notice.markdown) {
      blocks.push(...markdownToBlocks(notice.markdown));
      blocks.push(...createAttachmentBlocks(notice));
      blocks.push({
        object: "block",
        type: "divider",
        divider: {}
      });
      continue;
    }

    blocks.push({
      object: "block",
      type: "heading_3",
      heading_3: {
        rich_text: parseInline(notice.title || "제목 없음"),
        color: "default",
        is_toggleable: false
      }
    });
    blocks.push(createBlock("paragraph", parseInline(`등록일: ${notice.date || "-"} / 작성자: ${notice.author || "-"}`)));
    if (notice.notice_id) {
      blocks.push(createBlock("paragraph", parseInline(`공지 ID: ${notice.notice_id}`)));
    }
    if (notice.url) {
      blocks.push(createBlock("paragraph", [makeRichText("원문 링크: "), {
        type: "text",
        text: {
          content: notice.url,
          link: {
            url: notice.url
          }
        },
        annotations: {
          bold: false,
          italic: false,
          strikethrough: false,
          underline: false,
          code: false,
          color: "default"
        }
      }]));
    }
    if (notice.content) {
      for (const paragraph of String(notice.content).split(/\n{2,}/).map((entry) => entry.trim()).filter(Boolean)) {
        blocks.push(createBlock("paragraph", parseInline(paragraph)));
      }
    }
    blocks.push(...createAttachmentBlocks(notice));
    blocks.push({
      object: "block",
      type: "divider",
      divider: {}
    });
  }

  if (blocks.length && blocks[blocks.length - 1].type === "divider") {
    blocks.pop();
  }
  return blocks;
}

async function uploadSubjectNotices(subjectName, notices) {
  const toggleBlock = await ensureNoticeSubjectToggle(subjectName);
  let blockCount = 0;
  for (const notice of notices) {
    const appended = await appendNoticeToToggle(toggleBlock.id, notice);
    blockCount += appended.blockCount;
  }
  return {
    toggleBlock,
    blockCount,
    updated: true
  };
}

function createHeadingBlock(level, text) {
  return {
    object: "block",
    type: `heading_${level}`,
    [`heading_${level}`]: {
      rich_text: parseInline(text),
      color: "default",
      is_toggleable: false
    }
  };
}

function extractPlainTextFromRichText(richText = []) {
  return richText.map((entry) => entry.plain_text || entry.text?.content || "").join("").trim();
}

function extractNoticeIdFromBlock(block) {
  const blockValue = block?.[block.type] || {};
  const text = extractPlainTextFromRichText(blockValue.rich_text || []);
  const match = text.match(/^공지 ID:\s*(.+)$/);
  return match ? match[1].trim() : null;
}

async function collectNoticeIdsFromBlockTree(blockId) {
  const children = await listAllChildren(blockId);
  const noticeIds = new Set();
  for (const child of children) {
    const noticeId = extractNoticeIdFromBlock(child);
    if (noticeId) {
      noticeIds.add(noticeId);
    }
    if (child.has_children) {
      const nestedNoticeIds = await collectNoticeIdsFromBlockTree(child.id);
      for (const nestedNoticeId of nestedNoticeIds) {
        noticeIds.add(nestedNoticeId);
      }
    }
  }
  return noticeIds;
}

async function ensureNoticeSectionToggle(title) {
  return ensureToggleBlock(getNoticesRootPageId(), title);
}

async function ensureMaterialsRootPage() {
  const configuredPageId = String(settings.notion?.materials_page_id || "").trim();
  if (configuredPageId) {
    return {
      id: configuredPageId,
      url: await getPageUrl(configuredPageId),
      title: getMaterialsConfig().notion_root_title || "📚 강의자료",
      created: false
    };
  }
  return ensureChildPage(getRootPageId(), getMaterialsConfig().notion_root_title || "📚 강의자료");
}

async function ensureMaterialSubjectPage(subjectName) {
  const rootPage = await ensureMaterialsRootPage();
  const subjectPage = await ensureChildPage(rootPage.id, subjectName);
  return {
    rootPage,
    subjectPage
  };
}

function buildMaterialPageTitle(material) {
  const dateLabel = String(material.date || "").trim();
  if (dateLabel) {
    return `${material.title} (${dateLabel})`;
  }
  return material.title || material.material_key || "자료명 미상";
}

function createMaterialBlocks(material) {
  const blocks = [
    createHeadingBlock(1, material.title || "자료명 미상"),
    createBlock("paragraph", parseInline(`과목: ${material.subject_name || material.subject_id || "-"}`)),
    createBlock("paragraph", parseInline(`등록일: ${material.date || "-"} / 작성자: ${material.author || "-"}`))
  ];

  if (material.material_id) {
    blocks.push(createBlock("paragraph", parseInline(`자료 ID: ${material.material_id}`)));
  }
  if (material.url) {
    blocks.push(createBlock("paragraph", [makeRichText("원문 링크: "), makeLinkedRichText(material.url, material.url)]));
  }

  const files = Array.isArray(material.files) ? material.files : [];
  if (files.length) {
    blocks.push(createHeadingBlock(2, `원본 파일 (${files.length}개)`));
    for (const file of files) {
      const fileLabel = `${file.original_name || file.saved_name || "파일"} (${file.file_extension || file.mime_type || "미상"})`;
      blocks.push(createBlock("bulleted_list_item", file.drive?.url
        ? [makeLinkedRichText(fileLabel, file.drive.url)]
        : parseInline(fileLabel)));
      blocks.push(createBlock("paragraph", parseInline(`다운로드/추출/Drive: ${file.download?.status || "미상"} / ${file.extraction?.status || "미상"} / ${file.drive?.status || "미상"}`)));
      if (file.drive?.url) {
        blocks.push(createBlock("paragraph", [makeRichText("Drive 링크: "), makeLinkedRichText(file.drive.url, file.drive.url)]));
      }
    }
  }

  if (material.index) {
    blocks.push(createHeadingBlock(2, "핵심 요약"));
    blocks.push(createBlock("paragraph", parseInline(material.index.summary || "요약 없음")));
    if (Array.isArray(material.index.keywords) && material.index.keywords.length) {
      blocks.push(createHeadingBlock(2, "중요 개념/키워드"));
      for (const keyword of material.index.keywords) {
        blocks.push(createBlock("bulleted_list_item", parseInline(keyword)));
      }
    }
    if (Array.isArray(material.index.practical_details) && material.index.practical_details.length) {
      blocks.push(createHeadingBlock(2, "실질 정보"));
      for (const detail of material.index.practical_details) {
        blocks.push(createBlock("bulleted_list_item", parseInline(detail)));
      }
    }
    if (Array.isArray(material.index.preserved_points) && material.index.preserved_points.length) {
      blocks.push(createHeadingBlock(2, "원문 보존 정리"));
      for (const point of material.index.preserved_points) {
        blocks.push(createBlock("bulleted_list_item", parseInline(point)));
      }
    }
    const flags = material.index.relevant_flags || {};
    blocks.push(createHeadingBlock(2, "관련성"));
    blocks.push(createBlock("paragraph", parseInline(`과제: ${flags.assignment ? "예" : "아니오"} / 시험: ${flags.exam ? "예" : "아니오"} / 출석: ${flags.attendance ? "예" : "아니오"} / 실습: ${flags.practice ? "예" : "아니오"}`)));
    if (Array.isArray(material.index.uncertainties) && material.index.uncertainties.length) {
      blocks.push(createHeadingBlock(2, "불확실한 항목"));
      for (const item of material.index.uncertainties) {
        blocks.push(createBlock("bulleted_list_item", parseInline(item)));
      }
    }
    if (material.index.snippet) {
      blocks.push(createHeadingBlock(2, "검색용 스니펫"));
      blocks.push(createBlock("quote", parseInline(material.index.snippet)));
    }
    if (material.index.source_excerpt) {
      blocks.push(createHeadingBlock(2, "원문 발췌"));
      for (const paragraph of String(material.index.source_excerpt).split(/\n{2,}/).map((entry) => entry.trim()).filter(Boolean)) {
        blocks.push(createBlock("quote", parseInline(paragraph)));
      }
    }
  }

  if (material.content) {
    blocks.push(createHeadingBlock(2, "원문 메모"));
    for (const paragraph of String(material.content).split(/\n{2,}/).map((entry) => entry.trim()).filter(Boolean)) {
      blocks.push(createBlock("paragraph", parseInline(paragraph)));
    }
  }

  return blocks;
}

async function uploadMaterialsLibrary(materials) {
  const rootPage = await ensureMaterialsRootPage();
  const materialPages = [];
  let blockCount = 0;
  let added = 0;

  for (const material of materials) {
    const { subjectPage } = await ensureMaterialSubjectPage(material.subject_name || material.subject_id || "미상");
    const materialPage = await ensureChildPage(subjectPage.id, buildMaterialPageTitle(material));
    const blocks = createMaterialBlocks(material);
    await archiveAllChildren(materialPage.id);
    if (blocks.length) {
      await appendBlocks(materialPage.id, blocks);
      blockCount += blocks.length;
    }
    if (materialPage.created) {
      added += 1;
    }
    materialPages.push({
      material_key: material.material_key,
      page_id: materialPage.id,
      page_url: materialPage.url,
      created: materialPage.created === true,
      subject_page_id: subjectPage.id,
      subject_page_url: subjectPage.url
    });
  }

  return {
    pageId: rootPage.id,
    pageUrl: rootPage.url,
    added,
    total: materialPages.length,
    blockCount,
    material_pages: materialPages
  };
}

async function appendNoticeToToggle(toggleBlockId, notice) {
  const blocks = createNoticeBlocks([notice]);
  if (!blocks.length) {
    return { blockCount: 0 };
  }
  await appendBlocks(toggleBlockId, blocks);
  return { blockCount: blocks.length };
}

function buildReportSectionHeader(weekNo, reportDate) {
  return createHeadingBlock(2, `${Number(weekNo)}주차 (${reportDate || new Date().toISOString().slice(0, 10)})`);
}

async function uploadNoticeDashboard(notices) {
  const rootPageId = getNoticesRootPageId();
  const existingNoticeIds = await collectNoticeIdsFromBlockTree(rootPageId);
  const newNotices = notices.filter((notice) => {
    const noticeId = String(notice.notice_id || "").trim();
    return noticeId && !existingNoticeIds.has(noticeId);
  });

  if (!newNotices.length) {
    return {
      pageId: rootPageId,
      pageUrl: await getPageUrl(rootPageId),
      importantCount: 0,
      blockCount: 0,
      added: 0,
      total: existingNoticeIds.size
    };
  }

  const importantNotices = newNotices.filter((notice) => notice.importance === "important");
  const noticesBySubject = new Map();
  for (const notice of newNotices) {
    const key = notice.subject_name || notice.subject_id || "미상";
    if (!noticesBySubject.has(key)) {
      noticesBySubject.set(key, []);
    }
    noticesBySubject.get(key).push(notice);
  }

  let blockCount = 0;
  if (importantNotices.length) {
    const importantToggle = await ensureNoticeSectionToggle("🔴 중요 공지");
    if (importantToggle.created) {
      blockCount += 1;
    }
    for (const notice of importantNotices) {
      const appended = await appendNoticeToToggle(importantToggle.id, notice);
      blockCount += appended.blockCount;
    }
  }

  for (const [subjectName, subjectNotices] of noticesBySubject.entries()) {
    const toggleBlock = await ensureNoticeSubjectToggle(subjectName);
    if (toggleBlock.created) {
      blockCount += 1;
    }
    for (const notice of subjectNotices) {
      const appended = await appendNoticeToToggle(toggleBlock.id, notice);
      blockCount += appended.blockCount;
    }
  }

  return {
    pageId: rootPageId,
    pageUrl: await getPageUrl(rootPageId),
    importantCount: importantNotices.length,
    blockCount,
    added: newNotices.length,
    total: existingNoticeIds.size + newNotices.length
  };
}

async function uploadSchedulerReport(weekNo, markdownContent, reportDate) {
  const reportPage = await ensureChildPage(getRootPageId(), schedulerReportPageTitle);
  const blocks = markdownToBlocks(markdownContent).filter((block, index) => {
    if (index !== 0 || block.type !== "heading_1") {
      return true;
    }
    return extractPlainTextFromRichText(block.heading_1?.rich_text || []) !== schedulerReportPageTitle;
  });
  const children = [
    {
      object: "block",
      type: "divider",
      divider: {}
    },
    buildReportSectionHeader(weekNo, reportDate),
    ...blocks
  ];
  if (blocks.length) {
    await appendBlocks(reportPage.id, children);
  }
  return {
    ...reportPage,
    blockCount: blocks.length ? children.length : 0,
    updated: true
  };
}

function parseArgs(argv) {
  const args = {};
  for (const rawArg of argv) {
    if (!rawArg.startsWith("--")) {
      continue;
    }
    const [key, value = "true"] = rawArg.slice(2).split("=");
    args[key] = value;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.subject || !args.week || !args.lecture || !args.input) {
    throw new Error("Usage: node modules/notion_uploader.js --subject=... --week=2 --lecture=1 --input=data/notes/...md");
  }

  const inputPath = path.resolve(process.cwd(), args.input);
  const markdownContent = await fs.readFile(inputPath, "utf8");
  const result = await uploadNoteHierarchy({
    subjectName: args.subject,
    weekNo: Number(args.week),
    lectureNo: Number(args.lecture),
    markdownContent
  });

  console.log(JSON.stringify({
    ok: true,
    subject_page: result.subjectPage,
    week_page: result.weekPage,
    lecture_page: result.lecturePage
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  appendTelegramSendLog,
  createMaterialBlocks,
  createNoticeBlocks,
  ensureChildPage,
  ensureMaterialSubjectPage,
  ensureNoticeSubjectToggle,
  ensureSubjectPage,
  ensureWeekPage,
  markdownToBlocks,
  sendNotionUploadCompleteTelegram,
  uploadMaterialsLibrary,
  uploadNoticeDashboard,
  uploadSchedulerReport,
  uploadSubjectNotices,
  uploadLectureNote,
  uploadNoteHierarchy
};
