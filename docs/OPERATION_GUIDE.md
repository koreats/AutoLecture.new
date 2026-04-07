# AutoLecture Operation Guide

## 1. 시스템 시작/중지

- Phase A extraction/Drive memo: `docs/PHASE_A_OPERATIONS.md`

### 수동 실행

```bash
npm run orchestrator
```

### 3주차 드라이런

```bash
node modules/orchestrator.js --dry-run=true --week=3
```

### 주간 스케줄러 시작

```bash
npm run launchd:install
```

- 정기 실행은 `launchd`가 전담한다.
- `npm run schedule` / 내부 cron 경로는 폐기되었으며 사용하지 않는다.
- LaunchAgent 재적용은 항상 `npm run launchd:install`을 사용한다.
- 이 명령은 현재 스케줄 시각은 유지한 채, 실행 경로를 canonical 설정으로 다시 쓴다.
- canonical 설정:
  - `ProgramArguments`: `/opt/homebrew/bin/node`, `/Users/aimac/.local/bin/autolecture-launchd-runner.js`, `--project-root=/Volumes/ex_ssd/Projects/autolecture`
  - `stdout/stderr`: `~/.autolecture/launchd/stdout.log`, `~/.autolecture/launchd/stderr.log`
- `/bin/zsh` wrapper 또는 외장하드 로그 경로로 되돌리면 안 된다.

```bash
launchctl print gui/$(id -u)/com.autolecture.scheduler
```

### 중지

- 포그라운드 실행은 `Ctrl+C`로 종료한다.
- `tmux`, `screen`, `launchd`, `pm2` 같은 외부 프로세스 매니저를 사용 중이면 해당 도구에서 중지한다.

## 2. 텔레그램 명령어 사용법

| 명령어 | 사용 시점 | 설명 |
|--------|-----------|------|
| `인증완료` | 카카오 인증 요청 수신 후 | 스마트폰 인증 완료를 로그인 단계에 전달한다. |
| `상태` | 실행 중 | 현재 단계, 과목, 주차, 완료 개수를 응답한다. |
| `재시작` | 중단 후 | 다음 오케스트레이터 루프에서 재개 플래그를 확인하게 한다. |
| `강의시작` | 수동 시작이 필요할 때 | 현재 `state.json` 기준 주차 실행 요청을 기록한다. |
| `리포트` | 실행 완료 후 | 가장 최근 주차 리포트 요약을 전송한다. |
| `공지` | 중요 공지를 다시 보고 싶을 때 | 최근 중요 공지 요약을 전송한다. |

## 3. 모니터링 방법

### 텔레그램

- 시작, 과목별 수강 완료, 과목별 노트 완료, 공지 알림, 최종 리포트를 확인한다.
- 드라이런 메시지는 모두 `[DRY-RUN]` 접두사로 구분된다.
- 파일 정리 단계는 `notices` 이후 `verify` 이전에 실행되며, 성공적으로 노트+Notion 업로드된 강의의 MP3만 삭제한다.

### Notion

- 학습노트 루트: `settings.json -> notion.notes_root_page_id`
- 공지사항 통합 페이지: `settings.json -> notion.notices_page_id`
- 스케줄러 리포트 페이지: 학습노트 루트 하위 `📊 스케줄러 실행 리포트`

### 로그 파일

- 강의 재생 로그: `data/logs/play_lectures_*.jsonl`
- 오케스트레이터 로그: `data/logs/orchestrator_*.jsonl`
- 텔레그램 전송 로그: `data/logs/telegram_sends.jsonl`
- Whisper 배치 로그: `data/logs/whisper_weekNN_batch.jsonl`
- 리포트 산출물: `data/reports/weekNN_report.md`, `data/reports/weekNN_report.json`
- launchd stdout/stderr: `~/.autolecture/launchd/stdout.log`, `~/.autolecture/launchd/stderr.log`
- launchd preflight 리포트: `~/.autolecture/reports/latest_preflight_report.json`

## 4. 문제 해결

### 카카오 인증이 진행되지 않을 때

1. 텔레그램에서 최신 인증 요청 메시지를 확인한다.
2. 5분 안에 `인증완료`를 정확히 전송한다.
3. 3회 초과 타임아웃이면 `node scripts/login.js`로 로그인 단계만 재실행한다.
4. 예약 실행도 쿠키 만료 시 자동 로그인 절차로 진입하므로, 인증 요청이 오면 승인 후 같은 실행이 계속 진행되는지 확인한다.

### 세션 만료

1. `data/cookies.json`이 오래됐거나 비어 있으면 다시 로그인한다.
2. 필요하면 `npm run login` 또는 `node scripts/login.js`를 실행해 쿠키를 재생성한다.
3. 예약 실행은 유효 쿠키가 없더라도 자동 로그인 절차를 시도하고, 인증이 완료되지 않거나 LMS가 계속 거부하면 `failed` 상태와 실패 리포트를 남기고 종료한다.

### 강의 재생 실패

1. `data/logs/play_lectures_*.jsonl`에서 `lecture_attempt_failed`와 `lecture_failed_final`을 확인한다.
2. 스크린샷은 `data/investigation/`에서 확인한다.
3. 실패 강의는 다음 실행에서 재시도된다.

### Whisper 오류

1. `.venv`가 활성 가능한지 확인한다.
2. `data/logs/whisper_weekNN_batch.jsonl`와 표준 출력의 마지막 JSON 요약을 확인한다.
3. MPS 실패 시 스크립트는 CPU로 폴백한다.

### Notion / Telegram / Google Calendar API 오류

1. `config/settings.json`의 토큰/ID 값을 확인한다.
2. Calendar는 `data/google_token.json`이 없으면 생성이 실패할 수 있다.
3. 공지 수집은 Calendar 실패와 분리되어 진행되도록 설계되어 있으므로 공지 자체가 저장됐는지도 함께 확인한다.

## 5. 학기 초 설정 변경

### 과목 목록 변경

- `config/settings.json`의 `subjects` 배열을 수정한다.
- `config/subject_context.json`에도 동일한 `subject_id` 컨텍스트를 추가한다.

### 현재 주차 초기화

- `data/state.json`의 `current_week`를 원하는 값으로 수정한다.
- 필요하면 `completed` 배열도 초기화한다.

## 6. 파일 구조 참조표

| 경로 | 용도 |
|------|------|
| `modules/orchestrator.js` | 주간 자동 실행 메인 오케스트레이터 |
| `modules/telegram_handler.js` | 텔레그램 전송, 대기, 명령 처리 |
| `scripts/login.js` | 포털 로그인 + 카카오 인증 |
| `scripts/play_lectures.js` | 강의 재생 및 검증 |
| `scripts/download_audio.js` | MP3 다운로드 |
| `scripts/whisper_batch.py` | Whisper 배치 전사 |
| `modules/note_generator.js` | 학습노트/공지 OpenClaw 가공 |
| `modules/notion_uploader.js` | Notion 업로드 |
| `scripts/collect_notices.js` | 공지 수집, 가공, 알림, 캘린더 연동 |
| `data/state.json` | 현재 실행 상태 및 현재 주차 |
| `data/notices_history.json` | 공지 중복 방지 및 처리 이력 |
| `data/reports/` | 주차별 리포트 및 최신 요약 캐시 |
