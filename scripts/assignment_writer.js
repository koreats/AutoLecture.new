const fs = require("fs/promises");
const path = require("path");

const reportGenerator = require(path.join(__dirname, "..", "modules", "report_generator.js"));

const projectRoot = path.resolve(__dirname, "..");
const sessionDir = path.resolve(projectRoot, "data", "assignment_sessions");
const defaultSessionPath = path.join(sessionDir, "current.json");

function formatResolvedMetadata(metadata = {}, missingFields = []) {
  const lines = ["현재 자동으로 채운 메타데이터입니다.", ""];
  if (metadata.student_id) lines.push(`- 학번: ${metadata.student_id} (자동)`);
  if (metadata.student_name) lines.push(`- 이름: ${metadata.student_name} (자동)`);
  if (metadata.professor_name) lines.push(`- 교수명: ${metadata.professor_name} (자동/추론)`);
  if (metadata.submission_date) lines.push(`- 제출일: ${metadata.submission_date} (자동)`);
  if (!missingFields.length) {
    lines.push('', '필수 메타데이터가 모두 채워졌습니다. 확인 후 진행할 수 있습니다.');
  } else {
    lines.push('', `아직 필요한 항목: ${missingFields.join(', ')}`);
  }
  return lines.join('\n');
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

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeSelectionToken(value) {
  const text = normalizeText(value);
  const numbered = text.match(/^(\d+)/);
  return numbered ? numbered[1] : text;
}

function resolveSessionPath(sessionId) {
  return sessionId ? path.join(sessionDir, `${sessionId}.json`) : defaultSessionPath;
}

async function readSession(sessionId) {
  const sessionPath = resolveSessionPath(sessionId);
  try {
    return JSON.parse(await fs.readFile(sessionPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function writeSession(sessionId, payload) {
  const sessionPath = resolveSessionPath(sessionId);
  await fs.mkdir(path.dirname(sessionPath), { recursive: true });
  await fs.writeFile(sessionPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return sessionPath;
}

async function deleteSession(sessionId) {
  const sessionPath = resolveSessionPath(sessionId);
  await fs.rm(sessionPath, { force: true });
}

function formatSubjectList(subjects = []) {
  const lines = ["과제물로 바로 진행 가능한 과목 후보입니다.", ""];
  subjects.forEach((subject, index) => {
    lines.push(`${index + 1}. ${subject.subject_name}`);
    lines.push(`- 유형: ${subject.assignment_brief?.assignment_type}`);
    lines.push(`- 공지: ${subject.notice_title}`);
    if (subject.nearest_due_date) {
      lines.push(`- 마감: ${subject.nearest_due_date}`);
    }
    if (subject.assignment_brief?.topic_requirement) {
      lines.push(`- 주제/요구: ${subject.assignment_brief.topic_requirement}`);
    }
    if (subject.assignment_brief?.length_requirement) {
      lines.push(`- 분량: ${subject.assignment_brief.length_requirement}`);
    }
    if (subject.assignment_brief?.format_requirement) {
      lines.push(`- 형식: ${subject.assignment_brief.format_requirement}`);
    }
    lines.push("");
  });
  lines.push("과목 번호(예: 1)나 과목명을 보내 주세요.");
  return lines.join("\n");
}

function parseMetadataInput(input) {
  const text = String(input || "");
  const fields = {
    student_id: text.match(/학번\s*[:：]\s*(.+)/)?.[1]?.trim() || "",
    student_name: text.match(/이름\s*[:：]\s*(.+)/)?.[1]?.trim() || "",
    professor_name: text.match(/교수명\s*[:：]\s*(.+)/)?.[1]?.trim() || "",
    submission_date: text.match(/제출일\s*[:：]\s*(.+)/)?.[1]?.trim() || ""
  };
  return fields;
}

function formatTopicList(topics = []) {
  const lines = ["주제 후보입니다.", ""];
  topics.forEach((topic, index) => {
    lines.push(`${index + 1}. ${topic.title}`);
    lines.push(`- 근거: ${topic.rationale}`);
    lines.push(`- 자료 수: ${topic.source_count}`);
    lines.push(`- 난이도: ${topic.expected_difficulty}`);
    lines.push("");
  });
  lines.push("원하는 번호를 보내 주세요.");
  return lines.join("\n");
}

function formatQuestionSetPrompt(subjectDescription) {
  const brief = subjectDescription.subject.assignment_brief || {};
  return [
    `${subjectDescription.subject.subject_name} 과제는 레포트형이 아니라 문항 출제형 과제입니다.`,
    `- 공지: ${subjectDescription.subject.notice_title}`,
    `- 마감: ${subjectDescription.subject.nearest_due_date || "미상"}`,
    `- 범위: ${brief.scope_requirement || "미상"}`,
    `- 제출 형식: ${brief.format_requirement || "문서 제출"}`,
    "",
    "이제 이 과제 이해가 맞으면 `맞아`, 수정할 게 있으면 `수정`이라고 보내 주세요."
  ].join("\n");
}

function formatAssignmentBriefPrompt(subjectDescription) {
  const brief = subjectDescription.subject.assignment_brief || {};
  return [
    `${subjectDescription.subject.subject_name} 과제 요구사항을 이렇게 이해했습니다.`,
    `- 과제 유형: ${subjectDescription.assignment_type}`,
    `- 공지: ${subjectDescription.subject.notice_title}`,
    `- 마감: ${subjectDescription.subject.nearest_due_date || "미상"}`,
    brief.topic_requirement ? `- 주제/요구: ${brief.topic_requirement}` : null,
    brief.length_requirement ? `- 분량: ${brief.length_requirement}` : null,
    brief.format_requirement ? `- 형식: ${brief.format_requirement}` : null,
    brief.method_requirement ? `- 제출 방법: ${brief.method_requirement}` : null,
    brief.scope_requirement ? `- 범위: ${brief.scope_requirement}` : null,
    ...(brief.cautions || []).slice(0, 5).map((item) => `- 유의사항: ${item}`),
    '',
    '이해가 맞으면 `맞아`, 수정할 내용이 있으면 `수정`이라고 보내 주세요.'
  ].filter(Boolean).join('\n');
}

function formatQuestionSetScopePrompt() {
  return [
    '이제 어떤 형태로 만들지 골라 주세요.',
    '1. 문제지만',
    '2. 문제지 + 정답표',
    '3. 문제지 + 정답표 + 해설'
  ].join('\n');
}

function parseChoice(input, mapping) {
  const selection = normalizeSelectionToken(input);
  return mapping[selection] || null;
}

function formatMetadataPrompt() {
  return [
    "다음 메타데이터를 한 번에 보내 주세요.",
    "학번: ...",
    "이름: ...",
    "교수명: ...",
    "제출일: YYYY-MM-DD"
  ].join("\n");
}

function summarizeDraftForReview(result, label) {
  return [
    `${label} 초안이 생성됐습니다.`,
    result.markdown_path ? `- 초안 Markdown: ${result.markdown_path}` : null,
    result.submission_checklist?.length ? `- 체크리스트 항목: ${result.submission_checklist.length}개` : null,
    '',
    '그대로 제출본으로 확정하려면 `최종본`, 수정이 필요하면 수정 내용을 보내 주세요.'
  ].filter(Boolean).join('\n');
}

function formatReviewPrompt() {
  return [
    '다음 중 하나로 이어서 진행해 주세요.',
    '- `미리보기` : 초안 내용 일부를 채팅으로 확인',
    '- `파일전송` : 초안 파일을 Telegram으로 받아보기',
    '- `최종본` : 그대로 최종본으로 확정',
    '- 그 외 텍스트 : 수정 요청으로 간주'
  ].join('\n');
}

async function buildDraftPreviewMessage(session) {
  const markdownPath = session.result?.markdown_path ? path.resolve(projectRoot, session.result.markdown_path) : null;
  if (!markdownPath) {
    return '미리보기할 초안이 없습니다.';
  }
  const markdown = await fs.readFile(markdownPath, 'utf8').catch(() => '');
  const preview = markdown.split(/\n{2,}/).slice(0, 10).join('\n\n').slice(0, 3000);
  return ['초안 미리보기입니다.', '', preview, '', formatReviewPrompt()].join('\n');
}

async function sendDraftFileForReview(session) {
  const filePath = session.result?.hwpx_path || session.result?.docx_path;
  if (!filePath) {
    return '전송할 초안 파일이 없습니다. `미리보기`로 내용을 먼저 확인해 주세요.';
  }
  await reportGenerator.sendReportDocument({
    docxPath: filePath,
    subjectName: session.subject.subject_name,
    topicTitle: session.topic?.title || session.subject.notice_title,
    dryRun: false,
    sendResultPath: null
  });
  return '초안 파일을 Telegram으로 전송했습니다. 확인 후 `최종본` 또는 수정 내용을 보내 주세요.';
}

async function startAssignmentFlow(sessionId) {
  const listing = await reportGenerator.listReportableSubjects();
  const session = {
    step: "choose_subject",
    subjects: listing.subjects,
    created_at: new Date().toISOString()
  };
  const sessionPath = await writeSession(sessionId, session);
  return {
    ok: true,
    step: session.step,
    session_path: path.relative(projectRoot, sessionPath).replace(/\\/g, "/"),
    subjects: listing.subjects,
    message: formatSubjectList(listing.subjects)
  };
}

async function continueAssignmentFlow(sessionId, input) {
  const session = await readSession(sessionId);
  if (!session) {
    return startAssignmentFlow(sessionId);
  }

  if (session.step === "choose_subject") {
    const selection = normalizeSelectionToken(input);
    const subject = /^\d+$/.test(selection)
      ? session.subjects[Number(selection) - 1]
      : session.subjects.find((entry) => entry.subject_name === normalizeText(input) || entry.subject_id === selection || normalizeText(input).includes(entry.subject_name));
    if (!subject) {
      return { ok: false, step: session.step, message: "과목 번호 또는 과목명을 다시 보내 주세요." };
    }

    const description = await reportGenerator.describeAssignmentSubject(subject.subject_id);
    session.subject = description.subject;
    session.assignment_type = description.assignment_type;
    session.step = 'confirm_assignment_brief';
    await writeSession(sessionId, session);
    return {
      ok: true,
      step: session.step,
      assignment_type: description.assignment_type,
      message: formatAssignmentBriefPrompt(description)
    };
  }

  if (session.step === 'confirm_assignment_brief') {
    const selection = normalizeText(input);
    if (selection === '수정') {
      return { ok: false, step: session.step, message: '수정할 요구사항을 한 번에 적어 주세요. 그 내용을 반영해 다시 정리하겠습니다.' };
    }
    if (selection !== '맞아') {
      return { ok: false, step: session.step, message: '이해가 맞으면 `맞아`, 수정할 내용이 있으면 `수정`이라고 보내 주세요.' };
    }

    if (session.assignment_type === 'report') {
      const topics = await reportGenerator.generateTopicCandidates({ subjectId: session.subject.subject_id, limit: 5 });
      session.step = 'choose_topic';
      session.topic_candidates = topics.candidates;
      await writeSession(sessionId, session);
      return {
        ok: true,
        step: session.step,
        assignment_type: session.assignment_type,
        message: formatTopicList(topics.candidates),
        topics: topics.candidates
      };
    }

    if (['board_post', 'board_reply', 'participation_response', 'generic_document', 'document'].includes(session.assignment_type)) {
      session.step = 'choose_output_format';
      await writeSession(sessionId, session);
      return {
        ok: true,
        step: session.step,
        assignment_type: session.assignment_type,
        message: '이 과제는 문서/텍스트형 과제입니다. 출력 형식을 보내 주세요. 예: text, docx 또는 hwpx'
      };
    }

    session.step = 'choose_question_set_scope';
    await writeSession(sessionId, session);
    return {
      ok: true,
      step: session.step,
      assignment_type: session.assignment_type,
      message: formatQuestionSetScopePrompt()
    };
  }

  if (session.step === 'choose_question_set_scope') {
    const scope = parseChoice(input, {
      '1': 'questions_only',
      '문제지만': 'questions_only',
      '2': 'questions_with_answers',
      '문제지 + 정답표': 'questions_with_answers',
      '3': 'questions_with_answers_and_rationale',
      '문제지 + 정답표 + 해설': 'questions_with_answers_and_rationale'
    });
    if (!scope) {
      return { ok: false, step: session.step, message: formatQuestionSetScopePrompt() };
    }
    session.question_set_scope = scope;
    session.step = 'choose_output_format';
    await writeSession(sessionId, session);
    return {
      ok: true,
      step: session.step,
      message: `선택한 출력 범위: ${scope}\n이제 출력 형식을 보내 주세요. 예: docx 또는 hwpx`
    };
  }

  if (session.step === 'choose_topic') {
    const selection = normalizeSelectionToken(input);
    const topic = /^\d+$/.test(selection)
      ? session.topic_candidates[Number(selection) - 1]
      : session.topic_candidates.find((entry) => entry.title === normalizeText(input) || entry.topic_id === selection);
    if (!topic) {
      return { ok: false, step: session.step, message: '주제 번호를 다시 보내 주세요.' };
    }
    session.topic = topic;
    session.step = 'choose_output_format';
    await writeSession(sessionId, session);
    return {
      ok: true,
      step: session.step,
      message: `선택한 주제: ${topic.title}\n이제 출력 형식을 보내 주세요. 예: docx 또는 hwpx`
    };
  }

  if (session.step === 'choose_output_format') {
    const format = normalizeText(input).toLowerCase();
    if (!['text', 'docx', 'hwpx'].includes(format)) {
      return { ok: false, step: session.step, message: '출력 형식은 text, docx 또는 hwpx 중 하나로 보내 주세요.' };
    }
    session.output_format = format;
    if (['board_post', 'board_reply', 'participation_response', 'generic_document', 'document'].includes(session.assignment_type)) {
      const resolved = await reportGenerator.resolveMetadataDefaults({
        subjectId: session.subject.subject_id,
        subjectName: session.subject.subject_name,
        metadata: {
          subject_id: session.subject.subject_id,
          subject_name: session.subject.subject_name,
          topic_title: session.subject.notice_title || '',
          ...(session.metadata || {})
        }
      });
      session.metadata = { ...resolved.metadata, topic_title: session.subject.notice_title || '' };
      session.step = 'confirm_metadata_ready';
      await writeSession(sessionId, session);
      return {
        ok: true,
        step: session.step,
        message: `${formatResolvedMetadata(session.metadata, resolved.missing_fields)}\n\n이 설정으로 진행할까요? 맞으면 \`진행\`, 수정하려면 변경 내용을 보내 주세요.`
      };
    }
    session.step = 'choose_generation_mode';
    await writeSession(sessionId, session);
    return {
      ok: true,
      step: session.step,
      message: ['이제 생성 방식을 골라 주세요.', '1. 초안 먼저 만들기', '2. 바로 최종본 만들기'].join('\n')
    };
  }

  if (session.step === 'choose_generation_mode') {
    const mode = parseChoice(input, {
      '1': 'draft_first',
      '초안 먼저': 'draft_first',
      '2': 'final_direct',
      '바로 최종본': 'final_direct'
    });
    if (!mode) {
      return { ok: false, step: session.step, message: ['이제 생성 방식을 골라 주세요.', '1. 초안 먼저 만들기', '2. 바로 최종본 만들기'].join('\n') };
    }
    session.generation_mode = mode;
    const resolved = await reportGenerator.resolveMetadataDefaults({
      subjectId: session.subject.subject_id,
      subjectName: session.subject.subject_name,
      metadata: {
        subject_id: session.subject.subject_id,
        subject_name: session.subject.subject_name,
        topic_title: session.topic?.title || session.subject.notice_title || '',
        ...(session.metadata || {})
      }
    });
    session.metadata = { ...resolved.metadata, topic_title: session.topic?.title || session.subject.notice_title || '' };
    session.step = 'confirm_metadata_ready';
    await writeSession(sessionId, session);
    return {
      ok: true,
      step: session.step,
      message: `${formatResolvedMetadata(session.metadata, resolved.missing_fields)}\n\n이 설정으로 진행할까요? 맞으면 \`진행\`, 수정하려면 변경 내용을 보내 주세요.`
    };
  }

  if (session.step === 'confirm_metadata_ready') {
    const selection = normalizeText(input);
    if (selection !== '진행') {
      const metadataInput = parseMetadataInput(input);
      const resolved = await reportGenerator.resolveMetadataDefaults({
        subjectId: session.subject.subject_id,
        subjectName: session.subject.subject_name,
        metadata: {
          ...(session.metadata || {}),
          ...metadataInput,
          topic_title: session.topic?.title || session.subject.notice_title || ''
        }
      });
      session.metadata = { ...resolved.metadata, topic_title: session.topic?.title || session.subject.notice_title || '' };
      await writeSession(sessionId, session);
      return {
        ok: false,
        step: session.step,
        message: `${formatResolvedMetadata(session.metadata, resolved.missing_fields)}\n\n이 설정으로 진행할까요? 맞으면 \`진행\`, 수정하려면 변경 내용을 보내 주세요.`
      };
    }

    if (session.assignment_type === 'question_set') {
      if ((session.generation_mode || 'final_direct') === 'draft_first') {
        const result = await reportGenerator.generateReportDraft({
          subjectId: session.subject.subject_id,
          topic: null,
          assignmentBrief: { ...session.subject.assignment_brief, question_set_scope: session.question_set_scope },
          metadata: {
            ...session.metadata,
            subject_id: session.subject.subject_id,
            subject_name: session.subject.subject_name
          },
          outputFormat: session.output_format
        });
        session.step = 'review_question_set_draft';
        session.result = result;
        await writeSession(sessionId, session);
        return {
          ok: true,
          step: session.step,
          result,
          message: `${summarizeDraftForReview(result, `${session.subject.subject_name} question-set`)}\n\n${formatReviewPrompt()}`
        };
      }

      const result = await reportGenerator.generateReportDraft({
        subjectId: session.subject.subject_id,
        topic: null,
        assignmentBrief: { ...session.subject.assignment_brief, question_set_scope: session.question_set_scope },
        metadata: {
          ...session.metadata,
          subject_id: session.subject.subject_id,
          subject_name: session.subject.subject_name
        },
        outputFormat: session.output_format
      });
      session.step = 'completed';
      session.result = result;
      await writeSession(sessionId, session);
      await deleteSession(sessionId);
      return {
        ok: true,
        step: session.step,
        result,
        message: [
          `${session.subject.subject_name} question-set 생성이 완료됐습니다.`,
          result.docx_path ? `- DOCX: ${result.docx_path}` : null,
          result.hwpx_path ? `- HWPX: ${result.hwpx_path}` : null,
          `- Markdown: ${result.markdown_path}`
        ].filter(Boolean).join('\n')
      };
    }

    if ((session.generation_mode || 'final_direct') === 'draft_first') {
      const result = await reportGenerator.generateReportDraft({
        subjectId: session.subject.subject_id,
        topic: session.topic || null,
        assignmentBrief: session.subject.assignment_brief,
        metadata: {
          ...session.metadata,
          subject_id: session.subject.subject_id,
          subject_name: session.subject.subject_name
        },
        outputFormat: session.output_format
      });
      session.step = 'review_report_draft';
      session.result = result;
      await writeSession(sessionId, session);
      return {
        ok: true,
        step: session.step,
        result,
          message: `${summarizeDraftForReview(result, `${session.subject.subject_name} report`)}\n\n${formatReviewPrompt()}`
      };
    }

    session.step = 'review_report_draft';
    await writeSession(sessionId, session);
    return { ok: true, step: session.step, message: '메타데이터 확인이 끝났습니다. 이제 초안을 생성하겠습니다.' };
  }

  if (session.step === 'review_report_draft') {
    if (session.result) {
      const selection = normalizeText(input);
      if (selection === '미리보기') {
        return { ok: true, step: session.step, result: session.result, message: await buildDraftPreviewMessage(session) };
      }
      if (selection === '파일전송' || /파일.*전송|전송해줘/.test(selection)) {
        return { ok: true, step: session.step, result: session.result, message: await sendDraftFileForReview(session) };
      }
      if (selection === '최종본') {
        const result = session.result;
        session.step = 'completed';
        await writeSession(sessionId, session);
        await deleteSession(sessionId);
        return {
          ok: true,
          step: session.step,
          result,
          message: [
            `${session.subject.subject_name} report 최종본 확정이 완료됐습니다.`,
            result.docx_path ? `- DOCX: ${result.docx_path}` : null,
            result.hwpx_path ? `- HWPX: ${result.hwpx_path}` : null,
            `- Markdown: ${result.markdown_path}`
          ].filter(Boolean).join('\n')
        };
      }
      return {
        ok: false,
        step: session.step,
        message: formatReviewPrompt()
      };
    }

    const result = await reportGenerator.generateReportDraft({
      subjectId: session.subject.subject_id,
      topic: session.topic || null,
      assignmentBrief: session.subject.assignment_brief,
      metadata: {
        ...session.metadata,
        subject_id: session.subject.subject_id,
        subject_name: session.subject.subject_name
      },
      outputFormat: session.output_format
    });
    session.step = 'completed';
    session.result = result;
    await writeSession(sessionId, session);
    await deleteSession(sessionId);
    return {
      ok: true,
      step: session.step,
      result,
      message: [
        `${session.subject.subject_name} report 생성이 완료됐습니다.`,
        result.docx_path ? `- DOCX: ${result.docx_path}` : null,
        result.hwpx_path ? `- HWPX: ${result.hwpx_path}` : null,
        `- Markdown: ${result.markdown_path}`
      ].filter(Boolean).join('\n')
    };
  }

  if (session.step === 'review_question_set_draft') {
    if (session.result) {
      const selection = normalizeText(input);
      if (selection === '미리보기') {
        return { ok: true, step: session.step, result: session.result, message: await buildDraftPreviewMessage(session) };
      }
      if (selection === '파일전송' || /파일.*전송|전송해줘/.test(selection)) {
        return { ok: true, step: session.step, result: session.result, message: await sendDraftFileForReview(session) };
      }
      if (selection === '최종본') {
        const result = session.result;
        session.step = 'completed';
        await writeSession(sessionId, session);
        await deleteSession(sessionId);
        return {
          ok: true,
          step: session.step,
          result,
          message: [
            `${session.subject.subject_name} question-set 최종본 확정이 완료됐습니다.`,
            result.docx_path ? `- DOCX: ${result.docx_path}` : null,
            result.hwpx_path ? `- HWPX: ${result.hwpx_path}` : null,
            `- Markdown: ${result.markdown_path}`
          ].filter(Boolean).join('\n')
        };
      }
      return {
        ok: false,
        step: session.step,
        message: formatReviewPrompt()
      };
    }
  }

  return startAssignmentFlow(sessionId);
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
  const sessionId = args['session-id'] || 'telegram-current';
  const start = String(args.start || '').toLowerCase() === 'true';
  const input = args.input || '';

  const result = start
    ? await startAssignmentFlow(sessionId)
    : await continueAssignmentFlow(sessionId, input);

  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  startAssignmentFlow,
  continueAssignmentFlow
};
