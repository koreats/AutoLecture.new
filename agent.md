# CLAUDE.md - AutoLecture (KCU 한국사이버대학교)

## 프로젝트 개요

AutoLecture는 KCU(한국사이버대학교) 강의 사이트에서 매주 새로 오픈되는 강의를 자동 수강하고, 학습 노트를 생성하며, 공지사항을 관리하는 시스템이다.

**아키텍처**: OpenClaw + Playwright 하이브리드
**핵심 원칙**: 브라우저 조작은 Playwright 하드코딩, 지능형 판단은 LLM

## KCU 사이트 구조

- **포탈**: https://portal.kcu.ac/html/main/ssoko.html (로그인)
- **LMS**: https://lms.kcu.ac/dashBoard/std (대시보드 진입점, 강의 재생 시 과목 내부 경로 `/atnlcSubj/lectRoom`로 자동 이동, MP3 다운로드는 `/atnlcSubj/atnlcApe/list`)
- 포탈에서 로그인 후 SSO로 LMS 접근
- 인증: 학번 + 생년월일 + 카카오톡 2차 인증

## 과목 (8개, 사회복지학)

1. 노인복지론
2. 장기요양기술1
3. 인간행동과 사회환경
4. 사회복지학개론
5. 사회복지실천기술론
6. 사회복지조사론
7. 지역사회복지론
8. 사회복지법제와실천

## 기술 스택

- **Runtime**: Node.js v25.8.0 (OpenClaw 2026.3.8 기반)
- **Browser**: Playwright (Chromium, headed 모드 가능)
- **LLM**: OpenClaw 내장 OAuth 연동 GPT (openai-codex/gpt-5.4, 별도 API 키 없음)
- **STT**: Python 3.14.3 + OpenAI Whisper medium (M4 Mac MPS 가속, `.venv` 필수)
- **Messenger**: Telegram Bot
- **External**: Notion API, Google Calendar API
- **State**: JSON 로컬 파일

## 프로젝트 구조

```
autolecture/
├── CLAUDE.md
├── skill.md                        # OpenClaw 스킬 정의
├── skills/
│   ├── report-writer/SKILL.md      # 레포트 생성 워크플로우 스킬
│   └── exam-solver/SKILL.md        # 시험 문제 풀이 워크플로우 스킬
├── package.json
├── config/
│   ├── selectors.json              # CSS 셀렉터 (사이트 변경 시 이 파일만 수정)
│   ├── settings.json               # 전체 설정 + API 키
│   ├── note_prompt.md              # 학습 노트 LLM 프롬프트
│   └── google_credentials.json     # Google OAuth
├── scripts/
│   ├── investigate_site.js         # 사이트 구조 조사 (1회성)
│   ├── login.js                    # Playwright 로그인 + 카카오 인증
│   ├── play_lectures.js            # 강의 순차 재생
│   ├── download_audio.js           # MP3 다운로드
│   ├── collect_notices.js          # 공지사항 수집
│   ├── collect_materials.js        # 강의자료 수집
│   ├── solve_exam_questions.js     # 시험 문제 풀이 CLI
│   ├── ocr_exam_image.py           # 로컬 OCR helper
│   └── whisper_stt.py              # Whisper STT
├── modules/
│   ├── orchestrator.js             # 전체 워크플로우
│   ├── telegram_handler.js         # 텔레그램 송수신
│   ├── notion_uploader.js          # Notion 업로드
│   ├── calendar_sync.js            # Google Calendar
│   ├── state_manager.js            # 상태 관리
│   ├── note_generator.js           # LLM 노트 생성 (OpenClaw 연동)
│   ├── exam_solver.js              # 시험 OCR/검색/답변 생성
│   ├── report_template.js          # DOCX 레포트 템플릿
│   └── report_generator.js         # 레포트 후보/조사/초안 생성
├── data/
│   ├── state.json
│   ├── notices_history.json
│   ├── cookies.json
│   ├── investigation/              # 사이트 조사 결과 + 스크린샷
│   ├── audio/{subject}/w{NN}/
│   ├── transcripts/{subject}/w{NN}/
│   ├── logs/
│   └── browser_profile/
├── docs/
│   └── PRD_TDD_REFERENCE.md
└── tests/
```

## 현재 상태

- `config/settings.json` 단일 설정 파일 사용
- `scripts/login.js`, `scripts/play_lectures.js`, `scripts/download_audio.js` 구현 완료
- `scripts/whisper_stt.py`와 `modules/note_generator.js` 기반 24개 전사/노트 생성 완료
- `modules/notion_uploader.js` 구현 및 2주차 노트 24개 실업로드 완료
- `modules/calendar_sync.js`와 `scripts/collect_notices.js` 구현 완료, 실운영은 Google OAuth와 최신 LMS 쿠키 필요

## 핵심 설계 규칙

### 셀렉터는 반드시 외부 파일에서 로드
```javascript
const selectors = require('../config/selectors.json');
await page.click(selectors.login.btn_login); // ✅
// await page.click('button.btn-login');      // ❌ 절대 하드코딩 금지
```

### 설정값도 외부 파일에서 로드
```javascript
const settings = require('../config/settings.json');
```

### 랜덤 딜레이 필수
```javascript
async function randomDelay(min = 500, max = 2000) {
  await new Promise(r => setTimeout(r, Math.floor(Math.random() * (max - min) + min)));
}
```

### 상태 기록 필수 (중단 재개용)
```javascript
await state.update({ status: 'playing', current_subject: name, current_lecture: num });
await state.addCompleted({ subject, week, lecture, completed_at: new Date().toISOString() });
```

### 에러 시 텔레그램 알림 + 재시도
```javascript
async function withRetry(fn, desc, max = 3) {
  for (let i = 0; i < max; i++) {
    try { return await fn(); }
    catch (e) {
      if (i === max - 1) { await telegram.send(`❌ ${desc} 실패`); throw e; }
      await new Promise(r => setTimeout(r, 5000 * (i + 1)));
    }
  }
}
```

### KCU 특이사항
- portal.kcu.ac → lms.kcu.ac 도메인이 다름 (SSO/쿠키 공유 확인 필요)
- 카카오 인증은 자동화 불가 → 텔레그램으로 사용자에게 요청 후 대기
- LLM은 OpenClaw 내장 연동 사용 (별도 API 키 없음)
- Whisper는 M4 Mac MPS 가속 사용 (device: "mps")
- Whisper/STT는 반드시 `.venv` 활성화 후 실행

## 참조 문서
- `docs/PRD_TDD_REFERENCE.md`: 상세 요구사항 및 기술 설계
- `config/selectors.json`: 사이트 조사 결과 기반 셀렉터
- `config/settings.json`: 전체 설정
