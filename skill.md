---
name: autolecture
description: "KCU AutoLecture 오케스트레이터를 OpenClaw 에이전트에서 제어하고, 노트/공지/상태 데이터를 읽어 한국어로 응답하는 스킬."
---

# AutoLecture 스킬

KCU(한국사이버대학교) AutoLecture 프로젝트를 OpenClaw 에이전트에서 운영할 때 사용하는 스킬.

## 목적

- 스케줄링은 `launchd`(`com.autolecture.scheduler`)만 사용한다.
- OpenClaw는 텔레그램 수신, 자연어 응답, 수동 명령 실행을 담당한다.
- AutoLecture 코드와 데이터는 `/Volumes/ex_ssd/Projects/autolecture`에서 직접 읽는다.
- 예약 실행은 쿠키 만료 시 자동 로그인 절차로 진입하는 세미 자동 정책을 따른다.
- LaunchAgent 재설치는 항상 `npm run launchd:install`으로 수행한다.

## 워크스페이스

- 프로젝트 루트: `/Volumes/ex_ssd/Projects/autolecture`
- 기본 응답 언어: 한국어
- 시간대: `Asia/Seoul`

## 주요 데이터 경로

- 강의 노트: `data/notes/subj_*/w*/lec*.md`
- 전사 텍스트: `data/transcripts/subj_*/w*/lec*.json`
- 현재 상태: `data/state.json`
- 공지 이력: `data/notices_history.json`
- 최신 공지 요약: `data/reports/latest_notice_summary.json`
- 레포트 주제 캐시: `data/report_topics/*.json`
- 레포트 조사 번들: `data/report_research/**/research_bundle.json`
- 레포트 초안: `data/report_drafts/**/draft.json`, `data/report_drafts/**/report.docx`
- 시험 풀이 세션: `data/exam_sessions/<session_id>/`
- 최신 리포트: `data/reports/latest_weekly_report.json`
- 학기 스케줄: `data/schedule/full_schedule.json`
- 과목 컨텍스트: `config/subject_context.json`
- launchd 홈 로그: `/Users/aimac/.autolecture/launchd/stdout.log`, `/Users/aimac/.autolecture/launchd/stderr.log`
- launchd preflight 리포트: `/Users/aimac/.autolecture/reports/latest_preflight_report.json`

## 텔레그램 명령어 처리 규칙

### `강의시작`

- `node modules/orchestrator.js`를 실행한다.
- 이미 실행 중인지 `data/state.json`과 프로세스 상태를 먼저 확인한다.
- 실행을 시작하면 현재 주차와 시작 시각을 함께 알려준다.
- 쿠키가 만료된 상태라면 예약 실행도 자동 로그인 절차를 시도하고, 카카오 인증 요청이 오면 승인 후 같은 실행을 이어간다.

### `상태`

- `data/state.json`을 읽는다.
- 현재 상태, 주차, 과목, 단계, 완료 수를 짧게 요약한다.

### `재시작`

- `data/state.json`의 마지막 상태와 오류를 확인한다.
- 재개가 필요한 경우 `node modules/orchestrator.js`를 다시 실행한다.
- 무조건 새 작업을 중복 실행하지 말고 기존 실행 여부를 먼저 점검한다.

### `리포트`

- `data/reports/latest_weekly_report.json`을 우선 사용한다.
- 없으면 가장 최근 `data/reports/week*_report.json`을 찾아 요약한다.

### `공지`

- `data/reports/latest_notice_summary.json`을 우선 사용한다.
- 필요하면 `data/notices_history.json`을 함께 읽어 과제/시험/출석 관련 중요 항목만 요약한다.

### `과제물 작성` / `과제물작성` / `과제 작성` / `과제작성` / `레포트초안` / `레포트 초안` / `보고서`

- repo의 `skills/report-writer/SKILL.md` 워크플로우를 따른다.
- 먼저 `node scripts/generate_report_draft.js --subject-id=subj_xx --list-topics=true`로 주제 후보를 만든다.
- 사용자가 주제를 선택할 때까지 기다린다.
- 학번, 이름, 교수명, 제출일이 없으면 요청 후 기다린다.
- 메타데이터가 준비되면 로컬 초안을 생성한다.
- 실제 Telegram 파일 전송은 사용자가 승인할 때만 진행한다.
- 이 경로는 문서 제출형 과제 전체에 사용한다.
- 레포트형 과제와 문항 작성형 과제를 과제 유형에 맞게 분기한다.
- `.docx`는 repo의 정식 report CLI 경로로만 만들고, RTF fallback은 허용하지 않는다.

### `문제풀이` / `시험문제` / `퀴즈`

- 로컬 OCR을 먼저 사용한다.
- 기본 근거는 강의 노트 → 강의자료 → 공지 순서로 찾는다.
- 웹 검색은 명시적 허용 전까지 사용하지 않는다.
- 근거가 충분하면 `✅ 확실`, 일부만 있으면 `⚠️ 불확실`, 없으면 `❓ 근거 부족`으로 답한다.
- 수업 자료에서 확인되지 않으면 모른다고 답하고 추측하지 않는다.
- 실제 샘플 이미지가 없으면 먼저 요청하고 기다린다.

### `인증완료`

- `data/auth_pending.json`이 있는지 확인한다.
- 있으면 `data/auth_confirmed.json`을 생성하고 인증 완료 시각을 JSON으로 기록한다.
- 없으면 현재 인증 대기 중인 작업이 없다고 답한다.

## 자연어 응답 규칙

- 강의 내용 질문은 관련 `data/notes/` 파일을 읽고 답한다.
- 비교/요약 요청은 여러 강의 노트를 함께 읽고 공통점과 차이점을 정리한다.
- 시험/과제/일정 질문은 공지 요약과 학기 스케줄을 함께 확인한다.
- 레포트 요청은 강의 노트, 강의자료 인덱스, 공지 요약을 함께 읽어 주제 후보를 먼저 제안한다.
- 시험 문제 풀이 요청은 강의 노트, 강의자료, 공지 요약을 근거로 문제별 evidence를 붙여 답한다.
- 답변에 노트 내용을 인용할 때는 과목/주차/강의 출처를 적는다.

## 운영 원칙

- `launchd` 스케줄(`com.autolecture.scheduler`)이 유일한 정기 실행 경로다.
- LaunchAgent canonical 설정은 다음과 같다.
- `ProgramArguments`: `/opt/homebrew/bin/node`, `/Users/aimac/.local/bin/autolecture-launchd-runner.js`, `--project-root=/Volumes/ex_ssd/Projects/autolecture`
- `stdout/stderr`: `/Users/aimac/.autolecture/launchd/stdout.log`, `/Users/aimac/.autolecture/launchd/stderr.log`
- `/bin/zsh` wrapper 또는 프로젝트 볼륨 로그 경로를 다시 쓰면 안 된다.
- 사용자가 예약 시각 변경만 요청한 경우 코드/문서 파일을 편집하지 말고 `AUTOLECTURE_WEEKDAY=... AUTOLECTURE_HOUR=... AUTOLECTURE_MINUTE=... npm run launchd:install`만 사용한다.
- 예약 시각 변경 또는 예약 실행 테스트 전에는 `npm run integrity:snapshot`을, 결과 보고 전에는 `npm run integrity:check`를 실행해 코드 드리프트 여부를 함께 확인한다.
- `npm run schedule` / `--schedule=true` 내부 cron 경로는 폐기되었다.
- 텔레그램 수신은 OpenClaw Gateway가 담당한다.
- `modules/telegram_handler.js`는 발신 전용으로 취급한다.
- 카카오 인증 확인은 파일 시그널(`data/auth_pending.json`, `data/auth_confirmed.json`)로 처리한다.
- 드라이런은 외부 시스템 변경 없이 흐름과 메시지 형식만 점검한다.
- 예약 실행은 유효 쿠키가 없으면 자동 로그인 절차를 시도하고, 인증이 완료되지 않으면 실패 리포트를 남기고 종료한다.
