const fs = require("fs/promises");
const path = require("path");
const {
  AlignmentType,
  Document,
  Footer,
  Header,
  HeadingLevel,
  Packer,
  PageNumber,
  Paragraph,
  TableOfContents,
  TextRun,
  convertMillimetersToTwip
} = require("docx");

const settings = require(path.join(__dirname, "..", "config", "settings.json"));

function getReportConfig() {
  return settings.report || {};
}

function getLineSpacingTwip() {
  return Math.round(Number(getReportConfig().line_spacing || 1.5) * 240);
}

function createTextRun(text, options = {}) {
  const reportConfig = getReportConfig();
  return new TextRun({
    text: String(text || ""),
    bold: options.bold === true,
    italics: options.italics === true,
    font: options.font || reportConfig.default_body_font || "Batang",
    size: options.size || 22,
    break: options.breaks || 0
  });
}

function createParagraph(text, options = {}) {
  const children = Array.isArray(text)
    ? text
    : [createTextRun(text, {
        bold: options.bold,
        italics: options.italics,
        font: options.font,
        size: options.size
      })];
  return new Paragraph({
    children,
    alignment: options.alignment || AlignmentType.LEFT,
    heading: options.heading,
    spacing: {
      before: options.before ?? 0,
      after: options.after ?? 160,
      line: options.line ?? getLineSpacingTwip()
    },
    indent: options.indent,
    pageBreakBefore: options.pageBreakBefore === true
  });
}

function createHeading(text, level, options = {}) {
  const reportConfig = getReportConfig();
  const font = options.font || reportConfig.default_heading_font || "Malgun Gothic";
  const sizeByLevel = {
    [HeadingLevel.HEADING_1]: 30,
    [HeadingLevel.HEADING_2]: 26,
    [HeadingLevel.HEADING_3]: 24
  };
  return createParagraph([
    createTextRun(text, {
      bold: true,
      font,
      size: sizeByLevel[level] || 26
    })
  ], {
    heading: level,
    before: options.before ?? 240,
    after: options.after ?? 120,
    pageBreakBefore: options.pageBreakBefore === true
  });
}

function buildCoverChildren(payload) {
  const reportConfig = getReportConfig();
  const metadata = payload.metadata || {};
  const coverFont = reportConfig.default_cover_font || reportConfig.default_heading_font || "Malgun Gothic";
  const coverLines = [
    { label: "학교", value: metadata.school_name || reportConfig.default_school_name || "-" },
    { label: "과목", value: metadata.subject_name || "-" },
    { label: "학번", value: metadata.student_id || "-" },
    { label: "이름", value: metadata.student_name || "-" },
    { label: "제출일", value: metadata.submission_date || "-" },
    { label: "교수명", value: metadata.professor_name || "-" }
  ];

  const children = [
    createParagraph("", { after: 1200 }),
    createParagraph([
      createTextRun(metadata.school_name || reportConfig.default_school_name || "숭실사이버대학교", {
        bold: true,
        font: coverFont,
        size: 36
      })
    ], { alignment: AlignmentType.CENTER, after: 400 }),
    createParagraph([
      createTextRun(metadata.subject_name || "과목명 미상", {
        font: coverFont,
        size: 26
      })
    ], { alignment: AlignmentType.CENTER, after: 220 }),
    createParagraph([
      createTextRun(payload.report_title || metadata.topic_title || "레포트 제목 미상", {
        bold: true,
        font: coverFont,
        size: 30
      })
    ], { alignment: AlignmentType.CENTER, after: 1200 })
  ];

  for (const line of coverLines) {
    children.push(createParagraph([
      createTextRun(`${line.label}: `, { bold: true, font: coverFont, size: 24 }),
      createTextRun(line.value, { font: reportConfig.default_body_font || "Batang", size: 24 })
    ], {
      alignment: AlignmentType.CENTER,
      after: 180
    }));
  }

  children.push(createParagraph("", { pageBreakBefore: true }));
  return children;
}

function buildReferencesSection(references = []) {
  const children = [createHeading("참고문헌", HeadingLevel.HEADING_1, { pageBreakBefore: true })];
  if (!references.length) {
    children.push(createParagraph("참고문헌 없음"));
    return children;
  }

  for (const reference of references) {
    children.push(createParagraph(reference.citation || reference.text || "출처 정보 없음", {
      indent: {
        left: 360,
        hanging: 360
      },
      after: 120
    }));
  }

  return children;
}

function buildBodyChildren(payload) {
  const draft = payload.draft || {};
  const children = [
    new TableOfContents("목차", {
      hyperlink: true,
      headingStyleRange: "1-3"
    }),
    createHeading("서론", HeadingLevel.HEADING_1, { pageBreakBefore: true })
  ];

  for (const paragraph of draft.introduction || []) {
    children.push(createParagraph(paragraph));
  }

  children.push(createHeading("본론", HeadingLevel.HEADING_1, { pageBreakBefore: true }));
  for (const section of draft.body_sections || []) {
    children.push(createHeading(section.heading || "본론 섹션", HeadingLevel.HEADING_2));
    for (const paragraph of section.paragraphs || []) {
      children.push(createParagraph(paragraph));
    }
    for (const subsection of section.subsections || []) {
      children.push(createHeading(subsection.heading || "세부 항목", HeadingLevel.HEADING_3));
      for (const paragraph of subsection.paragraphs || []) {
        children.push(createParagraph(paragraph));
      }
    }
  }

  children.push(createHeading("결론", HeadingLevel.HEADING_1, { pageBreakBefore: true }));
  for (const paragraph of draft.conclusion || []) {
    children.push(createParagraph(paragraph));
  }

  return children.concat(buildReferencesSection(payload.references || []));
}

function buildDefaultHeader(metadata = {}) {
  return new Header({
    children: [
      createParagraph(`${metadata.subject_name || "과목명 미상"} / ${metadata.topic_title || metadata.report_title || "레포트"}`, {
        alignment: AlignmentType.RIGHT,
        size: 18,
        after: 0
      })
    ]
  });
}

function buildDefaultFooter() {
  return new Footer({
    children: [
      createParagraph([
        createTextRun("- ", { size: 18 }),
        new TextRun({ children: [PageNumber.CURRENT], size: 18 }),
        createTextRun(" -", { size: 18 })
      ], {
        alignment: AlignmentType.CENTER,
        after: 0
      })
    ]
  });
}

function buildReportDocument(payload) {
  const reportConfig = getReportConfig();
  const margins = reportConfig.margin_mm || {};
  const margin = {
    top: convertMillimetersToTwip(Number(margins.top || 25)),
    right: convertMillimetersToTwip(Number(margins.right || 25)),
    bottom: convertMillimetersToTwip(Number(margins.bottom || 25)),
    left: convertMillimetersToTwip(Number(margins.left || 30))
  };

  return new Document({
    creator: "AutoLecture",
    title: payload.report_title || payload.metadata?.topic_title || "AutoLecture Report",
    description: "AutoLecture generated university report draft",
    features: {
      updateFields: true
    },
    styles: {
      default: {
        document: {
          run: {
            font: reportConfig.default_body_font || "Batang",
            size: 22
          }
        }
      }
    },
    sections: [
      {
        properties: {
          titlePage: true,
          page: { margin }
        },
        headers: {
          first: new Header({ children: [] }),
          default: buildDefaultHeader(payload.metadata || {})
        },
        footers: {
          first: new Footer({ children: [] }),
          default: buildDefaultFooter()
        },
        children: [
          ...buildCoverChildren(payload),
          ...buildBodyChildren(payload)
        ]
      }
    ]
  });
}

async function writeReportDocx(payload, outputPath) {
  const document = buildReportDocument(payload);
  const buffer = await Packer.toBuffer(document);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, buffer);
  return {
    output_path: outputPath,
    size_bytes: buffer.length
  };
}

module.exports = {
  buildReportDocument,
  writeReportDocx
};
