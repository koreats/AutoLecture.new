# 요구사항 1~5 + Orchestrator 검증 보고서

- 검증 시각: 2026-03-15 (Asia/Seoul)

직접 확인한 파일:

- `modules/orchestrator.js`
- `scripts/login.js`
- `scripts/play_lectures.js`
- `scripts/collect_notices.js`
- `modules/note_generator.js`
- `modules/notion_uploader.js`
- `modules/telegram_handler.js`
- `modules/state_manager.js`
- `config/settings.json`
- `skill.md`
- `docs/OPERATION_GUIDE.md`
- `data/state.json`
- `data/reports/latest_weekly_report.json`
- `data/reports/latest_notice_summary.json`
- `data/reports/week03_report.md`

## [ 드라이런 신뢰성 판정 ]

드라이런 수치의 출처: 시뮬레이션 + 설정값 기반 + 일부 하드코딩

핵심 코드:

```js
// modules/orchestrator.js:25
const expectedLectureCount = (settings.subjects?.length || 0) * (settings.course?.lectures_per_week || 0);

// modules/orchestrator.js:496
const playbackResult = dryRun
  ? {
      ok: true,
      weekNo,
      totalPlayedCount: expectedLectureCount,
      totalSkippedCount: 0,
      totalFailedCount: 0,
      failures: [],
      missingLectures: [],
      elapsedMs: 0,
      runLogPath: null
    }
  : await runPlayback({ weekNo, sendTelegram: true });

// modules/orchestrator.js:241
async function sendDryRunPlaybackMessages(weekNo) {
  for (const subject of settings.subjects || []) {
    await telegram.send([
      `✅ [${subject.name}] ${weekNo}주차 수강 완료`,
      "재생: 3 | 스킵: 0 | 실패: 0",
      "소요: 45분 12초"
    ].join("\n"), { dryRun: true });
  }

  await telegram.send([
    `🎉 ${weekNo}주차 전 과목 수강 완료!`,
    "총 재생: 24 | 스킵: 0 | 실패: 0",
    "총 소요: 6시간 00분"
  ].join("\n"), { dryRun: true });
}
```

```js
// modules/orchestrator.js:141
async function generateAndUploadNotes(weekNo, options = {}) {
  const dryRun = options.dryRun === true;
  if (dryRun) {
    const allNotesUrl = notionPageUrl(settings.notion?.notes_root_page_id);
    for (const subject of settings.subjects || []) {
      const lines = [`📖 [${subject.name}] ${weekNo}주차 강의노트 생성 완료`];
      for (let lectureNo = 1; lectureNo <= settings.course.lectures_per_week; lectureNo += 1) {
        lines.push(`- ${lectureNo}강: ${weekNo}주차 ${lectureNo}강 요약 (${(7200 + (lectureNo * 111)).toLocaleString("en-US")}자)`);
      }
      lines.push(`🔗 Notion: ${allNotesUrl}`);
      await telegram.send(lines.join("\n"), { dryRun: true });
    }
```

```js
// modules/orchestrator.js:538
const playbackVerified = dryRun ? { count: playbackResult.totalPlayedCount } : await verifyPlayback(weekNo);
const audioVerified = dryRun ? { count: expectedLectureCount, validCount: expectedLectureCount } : await verifyAudio(weekNo);
const transcriptVerified = dryRun ? { count: expectedLectureCount, validCount: expectedLectureCount } : await verifyTranscripts(weekNo);
const noteVerified = dryRun ? { count: expectedLectureCount, validCount: expectedLectureCount } : await verifyNotes(weekNo);
```

```js
// scripts/collect_notices.js:271
if (dryRun) {
  const summary = {
    week_no: weekNo,
    items: history.processed_notices.filter((notice) => notice.importance === "important").slice(0, 5),
    notion_url: settings.notion?.notices_page_id ? `https://notion.so/${settings.notion.notices_page_id}` : null
  };
  await writeLatestNoticeSummary(summary);
  if (sendTelegram) {
    await telegram.send(`📢 ${weekNo}주차 공지사항 확인 완료\n새로운 공지가 없습니다.`, { dryRun: true });
  }
  return {
    ok: true,
    dryRun: true,
    weekNo,
    newNoticeCount: 0,
    importantCount: summary.items.length,
    noticesPageUrl: summary.notion_url,
    collected: []
  };
}
```

1. dry-run 모드에서 실제로 사이트 접속하는가?

- 아니오. `verifyLoginStage()`는 dry-run이면 즉시 `{ ok: true, label: "DRY-RUN" }` 반환 (`modules/orchestrator.js:86`)
- `runPlayback`, `runDownloadBatch`, `runWhisperStage`, `runNoticeCollection`도 dry-run 분기에서 실제 실행을 우회함 (`modules/orchestrator.js:496`, `516`, `523`; `scripts/collect_notices.js:271`)
- 브라우저를 여는 코드는 `scripts/collect_notices.js:292`, `scripts/login.js:178` 등에 있지만 dry-run 경로에서는 호출되지 않음

2. `"강의 재생: 24/24"` 수치 출처

- 실제 `state.json` 2주차 완료 데이터 기반 아님
- `expectedLectureCount = settings.subjects.length * settings.course.lectures_per_week` (`modules/orchestrator.js:25`)
- 실제 값은 설정 기반 8과목 x 3강 = 24
- 최종 메시지/리포트에서 `24/24`는 dry-run 검증값을 그대로 사용 (`modules/orchestrator.js:538`, `571`; `data/reports/week03_report.md:12`)

3. `"7,311자"` 수치 출처

- 실제 `data/notes/` 파일 읽은 값 아님
- 완전한 시뮬레이션 공식: `7200 + (lectureNo * 111)` (`modules/orchestrator.js:148`)
- 따라서 1강은 7,311자, 2강은 7,422자, 3강은 7,533자
- 즉 랜덤은 아니지만 실제 데이터도 아님

4. `Notion: https://notion.so/322c51b...` URL 출처

- 실제 Notion API 호출로 얻은 URL 아님
- 단순 설정값 조합:

```js
function notionPageUrl(pageId) {
  return pageId ? `https://notion.so/${pageId}` : null;
}
```

- dry-run 노트/리포트/공지 URL은 각각 `settings.notion.notes_root_page_id`, `settings.notion.notices_page_id`를 그대로 붙임 (`modules/orchestrator.js:144`, `589`; `scripts/collect_notices.js:275`)
- 실제 업로드 URL retrieval은 `ensureChildPage()`/`getPageUrl()`에서만 수행됨 (`modules/notion_uploader.js:101`, `179`), dry-run에서는 그 경로를 타지 않음

5. `"공지 수집: 신규 0건"` 출처

- 실제 사이트 접속 확인 아님
- dry-run 분기에서 `newNoticeCount: 0`을 하드세팅 (`scripts/collect_notices.js:281-288`)
- 동시에 Telegram에도 무조건 `"새로운 공지가 없습니다."` 전송 (`scripts/collect_notices.js:279`)

판정: ❌ 가짜 데이터를 실제 결과처럼 보이게 표시

- `[DRY-RUN]` 접두사는 붙지만, 숫자들이 너무 구체적이라 실제 결과처럼 오인 가능
- 특히 `24/24`, `45분 12초`, `7,311자`, `신규 0건`은 실측값이 아니라 시뮬레이션/하드코딩임

## [ 요구사항 반영 상세 ]

| # | 요구사항 | 판정 | 상세 |
|---|----------|------|------|
| 1 | 카카오 인증 텔레그램 처리 | ✅ | 텔레그램 요청 O, `waitForMessage("인증완료", 300000)` O, 3회 재시도 O, Enter/readline 제거 O, 3회 초과 알림 O |
| 2 | 과목별 수강 완료 메시지 | ✅ | 실제 실행 경로에서 과목별 알림 O, 전체 완료 알림 O |
| 3 | 노트 완료 메시지 + 링크 | ⚠️ | 과목별 알림 O, 전체 완료 O, 실제 실행은 `weekPage.url` 사용 O, 하지만 dry-run은 root page URL 사용, 강의 제목은 실제 제목이 아니라 `N주차 N강 요약` |
| 4 | 공지 LLM 가공 + 스마트 알림 | ⚠️ | LLM 가공 O, 일반/중요/없음 3분기 O, 중요도는 LLM 출력 의존, Notion은 누적 재구성 방식이지만 매주 새 공지만 추가하는 방식은 아님 |
| 5 | 스케줄러 리포트 Notion+텔레그램 | ⚠️ | 재검증 일부 O, Notion 리포트 O, 텔레그램 요약 O, 그러나 dry-run 검증 수치는 가짜이며 Notion 업로드 재검증은 로그 기반이 아님 |

## [ 추가 확인 ]

| 항목 | 판정 | 상세 |
|------|------|------|
| 텔레그램 명령어 6개 | ✅ | `인증완료`, `상태`, `재시작`, `강의시작`, `리포트`, `공지` 구현 확인 (`modules/telegram_handler.js:320-352`) |
| skill.md 스케줄 | ✅ | `매주 월요일 14:00`, `0 14 * * 1` 기재 (`skill.md:5-7`) |
| 운영 가이드 | ✅ | 파일 존재, 118줄, 6개 명령어 설명 포함 (`docs/OPERATION_GUIDE.md`) |
| current_week 자동 증가 | ❌ | `config/settings.json`이 아니라 `data/state.json`만 갱신 (`modules/orchestrator.js:463-470`) |
| 드라이런 메시지 형식 | ⚠️ | `[DRY-RUN]` 접두사 O (`modules/telegram_handler.js:115-123`), 하지만 내용은 실제처럼 보이는 가짜 수치 |

## [ ⚠️/❌ 항목 구체적 문제 ]

- 드라이런 재생 수치가 가짜
  - 위치: `modules/orchestrator.js:496-507`, `241-255`
  - 문제: `24/24`, `3`, `45분 12초`, `6시간 00분`이 실제 검증값이 아니라 시뮬레이션 문자열
  - 해결: dry-run 메시지에 `예상/시뮬레이션` 명시, 또는 실제 기존 데이터 읽어서 `참고용`으로 구분

- 드라이런 노트 글자수가 가짜
  - 위치: `modules/orchestrator.js:148`
  - 문제: `7200 + lectureNo * 111` 공식으로 만든 임의값
  - 해결: 실제 파일 미생성 주차면 `미생성(시뮬레이션)`으로 표기, 기존 파일 기반이면 실제 길이 계산

- dry-run Notion 링크가 실제 업로드 페이지 링크가 아님
  - 위치: `modules/orchestrator.js:144`, `589`; `scripts/collect_notices.js:275`
  - 문제: settings의 page id를 그대로 URL로 조합
  - 해결: dry-run에서는 `예상 루트 페이지`로 표기하거나 링크 생략

- 공지 dry-run이 실제 수집 결과가 아님
  - 위치: `scripts/collect_notices.js:271-289`
  - 문제: 사이트 미접속 상태에서 무조건 `newNoticeCount: 0`, `"새로운 공지가 없습니다."`
  - 해결: `실제 수집 미수행` 문구로 변경

- 과목별 노트 완료 메시지의 링크/제목 정확도 부족
  - 위치: `modules/orchestrator.js:146-150`, `192-224`
  - 문제: 실제 실행은 `weekPage.url`만 사용하고 각 강의별 페이지 URL은 안 보냄; dry-run 제목도 실제 강의 제목이 아님
  - 해결: 실제 실행은 `lecturePage.url` 또는 최소 실제 제목을 포함하고, dry-run은 `가상 제목` 명시

- 중요 공지 판별이 코드상 deterministic하지 않음
  - 위치: `modules/note_generator.js:198-227`, `230-245`
  - 문제: 중요 기준은 프롬프트로 LLM에 지시할 뿐, 코드에서 시험/퀴즈/레포트 키워드 판별을 직접 하지 않음
  - 해결: LLM 결과 외에 키워드 fallback 판별 추가

- 공지 Notion 페이지가 `새 공지만 추가` 방식이 아님
  - 위치: `modules/notion_uploader.js:521-571`
  - 문제: `archiveAllChildren(rootPageId)`로 기존 페이지 블록 전체 삭제 후 history 전체를 다시 그림 (`modules/notion_uploader.js:523`)
  - 해결: block upsert 또는 append-only 전략으로 변경

- 리포트 Notion 페이지도 destructive rewrite
  - 위치: `modules/notion_uploader.js:573-585`
  - 문제: `archiveAllChildren(reportPage.id)` 후 cumulative markdown 재업로드
  - 해결: 최신 주차 블록 prepend 또는 section-level upsert

- Notion 업로드 재검증 부족
  - 위치: `modules/orchestrator.js:557`, `575`
  - 문제: `notion_count`는 `noteResult.successCount`만 사용; 업로드 로그/페이지 존재 재검증 아님
  - 해결: `uploadNoteHierarchy` 반환 URL/id 기록 후 별도 검증, 또는 업로드 로그 파일 기반 체크 추가

- current_week 증가 대상이 요구와 다름
  - 위치: `modules/orchestrator.js:463-470`
  - 문제: 사용자는 `config/settings.json` 증가를 요구했는데 실제 코드는 `data/state.json`만 갱신
  - 해결: 요구사항대로 `settings.json.course.current_week` 저장 또는 명시적으로 요구 변경 설명

- total_weeks 초과 시 `전체 학기 수강 완료` 알림 없음
  - 위치: `modules/orchestrator.js:465`, `568`
  - 문제: `Math.min()`으로 14에서 clamp만 하고 종료 알림 없음
  - 해결: 마지막 주차 완료 시 별도 semester-complete Telegram message 추가

## [ 드라이런 vs 실제 실행 차이점 ]

- 드라이런은 브라우저/LMS/Notion/Calendar를 실제로 검증하지 않음
- 드라이런의 `24/24`, `0건`, `7,311자`, `45분 12초`는 실측값이 아니라 설정/하드코딩
- 실제 실행에서는:
  - 로그인: `ensureAuthenticatedSession()`과 `scripts/login.js`로 실제 브라우저 사용
  - 재생: `runPlayback()` 실행
  - 노트: 실제 transcript 읽고 `generateLectureNote()` 호출
  - 공지: Playwright로 LMS 접속 후 스크랩
  - Notion: `uploadNoteHierarchy()`, `uploadNoticeDashboard()`, `uploadSchedulerReport()` 실제 API 호출
- 즉 드라이런은 `흐름/메시지 형식 확인` 수준이고, `실제 결과 확인` 용도로 보면 안 됨

## [ 다음 단계 권장 ]

1. 드라이런 메시지에 `시뮬레이션 값` 또는 `예상값`을 명시해서 실제 결과처럼 보이지 않게 수정
2. `config/settings.json`의 `current_week` 저장 요구가 진짜 필요하면 `modules/orchestrator.js` 저장 대상을 `data/state.json`만이 아니라 `config/settings.json`까지 확장
3. 공지/리포트 Notion 업데이트를 destructive rewrite 대신 append/upsert 방식으로 바꿔서 `기존 유지 + 새 공지만 추가` 요구에 맞추기
