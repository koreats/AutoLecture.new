# AutoLecture PRD / TDD Reference

## 목적

KCU 포탈과 LMS에서 다음 흐름을 자동화하는 로컬 프로젝트다.

1. 로그인 및 카카오 2차 인증 대기
2. 주차별 강의 재생
3. 공지사항 수집
4. 음성 추출 및 STT
5. 노트 생성과 외부 서비스 연동

## 현재 기준

- 포탈 로그인 URL: `https://portal.kcu.ac/html/main/ssoko.html`
- LMS 진입 URL: `https://lms.kcu.ac/dashBoard/std`
- 강의 재생 시 과목 내부 경로로 `/atnlcSubj/lectRoom`에 자동 이동
- MP3 다운로드 경로: `/atnlcSubj/atnlcApe/list`
- 조사 산출물 위치: `data/investigation/`
- 셀렉터 관리 파일: `config/selectors.json`
- 실행 설정 파일: `config/settings.json`
- Whisper 실행 환경: `.venv` + `medium` + `mps`

## Phase 0 완료 조건

- 프로젝트 기본 디렉토리와 의존성이 준비되어 있다.
- `config/settings.json`에 로그인/연동/브라우저 설정이 채워져 있다.
- `scripts/investigate_site.js`로 실제 사이트를 조사해 스크린샷, HTML, JSON 분석 파일을 남긴다.
- 조사 결과를 `config/selectors.json`에 반영한다.
- `REPORT.md`에 조사 결과와 리스크를 정리한다.

## Phase 1 완료 조건

- `modules/state_manager.js`가 중단 재개용 상태 파일을 읽고 쓸 수 있다.
- `modules/telegram_handler.js`가 텔레그램 송수신과 사용자 확인 대기를 처리한다.

## Phase 2 완료 조건

- `scripts/login.js`가 포탈 로그인, 카카오 인증 대기, LMS 진입까지 수행한다.
- `scripts/play_lectures.js`가 현재 주차 강의를 순차 재생한다.
- `scripts/download_audio.js`가 수강일람 경로에서 MP3를 저장한다.
- `scripts/collect_notices.js`가 저장 쿠키를 재사용해 공지를 수집한다.

## Phase 3 완료 조건

- `scripts/whisper_stt.py`가 `.venv` 기반 Whisper `medium`/`mps`로 JSON 전사를 생성한다.
- `modules/note_generator.js`가 전처리 → 구조분석 → 노트생성 → 후처리 흐름으로 학습 노트를 생성한다.

## Phase 4 완료 조건

- `modules/notion_uploader.js`가 과목 > 주차 > 강의 계층으로 노트를 업로드한다.
- `modules/notion_uploader.js`가 공지사항 페이지용 과목별 토글 블록도 갱신할 수 있다.
- `modules/calendar_sync.js`가 Google OAuth URL 생성, 코드 교환, 이벤트 생성/삭제, 중복 탐지를 지원한다.

## 테스트 기준

- `node tests/validate_config.js`
- `node -e "require('playwright')"`
- `node -e "require('node-telegram-bot-api')"`
- `node -e "require('@notionhq/client')"`
- `node -e "require('googleapis')"`
- `node -e "require('node-cron')"`
- `npx playwright install --dry-run chromium`

## 메모

- 카카오 인증은 수동 확인이 필요하므로 headed 브라우저를 유지한다.
- 셀렉터는 코드에 하드코딩하지 않고 `config/selectors.json`에서만 읽는다.
- 사이트 구조 변경 시 `scripts/investigate_site.js`를 다시 실행해 조사 산출물을 갱신한다.
- 시스템 `python3`에는 `torch`, `whisper`가 없을 수 있으므로 STT는 반드시 `.venv`를 활성화한 상태에서 실행한다.
