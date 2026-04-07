# CLAUDE.md - AutoLecture (KCU 한국사이버대학교)

## 프로젝트 개요

AutoLecture는 KCU(한국사이버대학교) 포탈과 LMS를 대상으로 강의 자동 수강, 공지 수집, 학습 노트 생성까지 연결하는 로컬 자동화 프로젝트다.

현재 저장소는 Phase 0 조사 단계에서 출발했지만, 아래 구현이 추가로 진행된 상태다.

1. 로컬 실행 가능한 프로젝트 구조 초기화
2. 실제 KCU 사이트의 로그인/LMS/플레이어/공지사항 구조 조사
3. MP3 다운로드, Whisper 전사, OpenClaw 노트 생성 파이프라인 구현
4. Notion 업로드, Google Calendar 연동, 공지 수집 스크립트 초안 구현

## 대상 서비스

- 포탈 로그인: `https://portal.kcu.ac/html/main/ssoko.html`
- LMS 대시보드: `https://lms.kcu.ac/dashBoard/std`
- 인증 방식: 학번 + 생년월일 + 카카오톡 2차 인증

## 과목 목록

1. 노인복지론
2. 장기요양기술1
3. 인간행동과 사회환경
4. 사회복지학개론
5. 사회복지실천기술론
6. 사회복지조사론
7. 지역사회복지론
8. 사회복지법제와실천

## 실행 환경

- macOS
- Node.js `v25.8.0`
- Python `3.14.3`
- OpenClaw `2026.3.8`
- Playwright Chromium headed 모드 사용
- Whisper `medium`, device=`mps`
- Python 패키지(`torch`, `whisper`)는 `.venv`에 설치되어 있음

## 프로젝트 구조

```text
autolecture/
├── CLAUDE.md
├── skill.md
├── package.json
├── config/
│   ├── selectors.json
│   ├── settings.json
│   ├── note_prompt.md
│   └── google_credentials.json
├── scripts/
│   └── investigate_site.js
├── modules/
├── data/
│   ├── audio/
│   ├── transcripts/
│   ├── logs/
│   ├── browser_profile/
│   └── investigation/
├── docs/
└── tests/
```

## 핵심 규칙

### 셀렉터는 반드시 외부 파일에서 관리

사이트 구조가 바뀌면 우선 `config/selectors.json`을 갱신한다.

### 설정은 `config/settings.json`에서만 로드

로그인 정보, 외부 연동 토큰, 스케줄, 브라우저 설정은 코드에 하드코딩하지 않는다.

### 조사 산출물은 모두 `data/investigation/`에 저장

- 페이지별 스크린샷
- HTML 스냅샷
- JSON 분석 파일
- 최종 요약 리포트

### 브라우저는 기본적으로 headed 모드

카카오 인증 확인이 필요하므로 조사 단계에서는 `headless: false`를 유지한다.

### 실패해도 중간 결과를 남긴다

각 단계는 JSON과 스크린샷을 즉시 저장해 다음 실행에서 원인 추적이 가능해야 한다.

### Whisper/STT 실행은 반드시 `.venv` 사용

- `source .venv/bin/activate` 후 실행한다.
- 시스템 `python3`에는 `torch`, `whisper`가 없을 수 있으므로 `.venv` 미활성 상태에서 STT를 실행하지 않는다.

### MP3 다운로드는 수강일람 방식이 기본

- 실제 MP3 추출 진입점은 강의실이 아니라 수강일람 경로 `/atnlcSubj/atnlcApe/list`다.
- `scripts/download_audio.js`는 수강일람 버튼(`button.btnDwnld[data-media-type='mp3']`)을 우선 사용한다.

## 현재 구현 상태

- `scripts/login.js`: 포탈 로그인 + 카카오 인증 대기 + LMS 대시보드 이동 + 쿠키 저장 구현
- `scripts/play_lectures.js`: 저장 쿠키 재사용 기반 강의 재생 구현
- `scripts/download_audio.js`: 수강일람 기반 MP3 다운로드 구현
- `scripts/whisper_stt.py`: Whisper `medium` + `mps` + JSON 출력 구현
- `modules/note_generator.js`: OpenClaw 4단계 노트 생성 및 검증 구현
- `modules/notion_uploader.js`: 과목/주차/강의 계층 업로드 및 공지 토글 업로드 구현
- `modules/calendar_sync.js`: OAuth URL 생성, 코드 교환, 이벤트 생성/삭제, 중복 탐지 구현
- `scripts/collect_notices.js`: 공지 수집/중복 기록/Notion/Calendar/Telegram 연동 초안 구현

## Phase 0 산출물

- `data/investigation/login_analysis.json`
- `data/investigation/auth_modal_analysis.json`
- `data/investigation/portal_home_analysis.json`
- `data/investigation/lms_room_analysis.json`
- `data/investigation/lecture_list_analysis.json`
- `data/investigation/player_analysis.json`
- `data/investigation/notice_analysis.json`
- `data/investigation/REPORT.md`
- `config/selectors.json`

## 구현 메모

- 포탈 공개 HTML에서 카카오 로그인 탭의 핵심 셀렉터는 이미 확인됨:
  - `#idKakao`
  - `#birthKakao`
  - `#ex_chk03`
  - `#loginBtnKakao`
  - `#kakaoCert`
  - `#kakaoLoginTransBtn`
- LMS 진입점은 `https://lms.kcu.ac/dashBoard/std`이며, 과목 선택 후 강의 재생 시 내부 경로 `/atnlcSubj/lectRoom`로 자동 이동된다.
- MP3 다운로드는 실제 강의실이 아니라 수강일람 경로(`/atnlcSubj/atnlcApe/list`)를 통해 수행된다.
- LMS 접근 전 비로그인 상태에서는 다시 포탈 로그인으로 리다이렉트되므로 SSO/쿠키 공유 여부를 실제 로그인 후 재확인해야 한다.
- 공개 HTML에는 숭실사이버대학교 브랜딩이 보이므로, 이 불일치는 조사 리포트에 별도로 기록한다.
