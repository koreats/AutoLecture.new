========================================
AutoLecture 전체 진행 상태 보고서
보고 시각: 2026-03-14 23:48:53 KST

[ 요약 ]
- 전체 TASK: 10개
- 완료: 3개
- 부분 완료: 4개
- 미착수: 3개
- 이슈 있음: 7개

[ 상세 ]

| # | 항목 | 상태 | 상세 |
|---|---|---|---|
| 1 | verifyCompletion 버그 수정 | ⚠️ 부분 | `scripts/play_lectures.js`에 `selectWeek()` 추가됨(`scripts/play_lectures.js:1029`), `waitForWeekLectureList()` 추가됨(`scripts/play_lectures.js:486`, `scripts/play_lectures.js:1034`), `node --check scripts/play_lectures.js` 통과. 다만 실제 전체 재실행 검증은 안 했고 코드 수정+정적 검증만 됨. |
| 2 | 실행 리포트 | ✅ 완료 | `data/reports/week02_report.md` 존재. 과목별 결과표, 오류/복구 내역, 최종 판정 포함 확인됨. |
| 3 | MP3 다운로드 | ✅ 완료 | 수강일람 조사 파일 존재: `data/investigation/09_syllabus_subj01.png`, `data/investigation/html/09_syllabus_subj01.html`. 수강일람 URL `/atnlcSubj/atnlcApe/list` 확인됨. `config/selectors.json`에 `syllabus.menu_tab`, `lecture_table`, `lecture_row`, `audio_download_btn` 등 추가됨. `scripts/download_audio.js`는 `button.btnDwnld[data-media-type='mp3']`의 `data-file-path`를 읽고, Playwright `acceptDownloads: true` + `page.waitForEvent('download')` + `download.saveAs()`를 기본 경로로 사용함. 직접 POST(`/atnlcSubj/atnlcApe/lectDwnldMP3`)와 기존 네트워크/비디오 추출 fallback을 남겨둠. `data/audio/`에 MP3 24개 존재, `ffprobe` 검증 결과 정상 24개/비정상 0개/0바이트 0개. |
| 4 | Whisper STT | ⚠️ 부분 | 시스템 `python3`에는 `torch`, `whisper` 없음. `.venv`에는 `torch 2.10.0`, `whisper 20250625`, `MPS: True`. 현재 활성 설정은 `config/settings.json` 기준 `model=medium`, `batch_size=8`. `scripts/whisper_stt.py`는 argparse CLI, JSON(`metadata + segments + full_text`), 메모리 사용량(`memory_mb`) 출력/기록 구현됨. 다만 전사 완료 JSON은 2개뿐이며 둘 다 같은 강의(`lec3.json`, `lec3.medium.json`)라서 실질 완료는 1/24 강의 수준. |
| 5 | 강의 노트 생성 스킬 | ⚠️ 부분 | `modules/note_generator.js`에 4단계 파이프라인 구현됨: 전처리 → 구조분석(OpenClaw JSON) → 노트생성(OpenClaw) → 후처리/검증. `config/subject_context.json` 생성됨, 8과목 모두 `field`, `key_themes`, `note_focus` 포함. `config/note_prompt.md`는 기본 템플릿 그대로이며 별도 대폭 개정은 안 됨. 품질 검증 로직 존재(필수 섹션, 길이, 링크, 재시도 1회). 실제 노트는 2개(`data/notes/subj_01/w02/lec3.md`, `data/notes/subj_01/w02/lec3.medium.md`)만 생성됨. 실질 완료는 1/24 강의 수준. |
| 6 | Notion 업로드 | ❌ 미착수 | `modules/notion_uploader.js` 없음. 실제 연결 테스트/업로드/Page hierarchy 생성 기록 없음. 설정값만 존재(`config/settings.json`). |
| 7 | Google Calendar | ❌ 미착수 | `modules/calendar_sync.js` 없음. Google OAuth 미완료. `data/google_token.json` 없음. 테스트 이벤트 생성/삭제 기록 없음. |
| 8 | 공지사항 수집 | ❌ 미착수 | `scripts/collect_notices.js` 없음. 공지 selectors는 `config/selectors.json`에 있으나 실제 수집/Notion/Calendar 통합 실행 흔적 없음. |
| 9 | 텔레그램 상태응답 | ✅ 완료 | `modules/telegram_handler.js`에 `startListening()`(`modules/telegram_handler.js:203`), `stopListening()`(`modules/telegram_handler.js:224`) 구현됨. `"상태"` 수신 시 `data/state.json` 요약 응답(`modules/telegram_handler.js:190-193`), `"재시작"` 처리(`modules/telegram_handler.js:196-199`) 구현됨. |
| 10 | 문서/설정 정합성 | ⚠️ 부분 | 활성 `config/settings.json`은 `lms_lecture_url = https://lms.kcu.ac/dashBoard/std`로 올바름. 하지만 루트 `settings.json`은 여전히 `https://lms.kcu.ac/atnlcSubj/lectRoom`와 `large-v3`, `batch_size:16`을 유지해 충돌 가능성 있음. `CLAUDE.md`, `agent.md`, `docs/PRD_TDD_REFERENCE.md`에는 `lectRoom`이 보조 설명으로 남아 있음. `config/selectors.json`의 빈 셀렉터는 2개: `player.audio_element`, `notice.pagination`. |

[ 원래 지시와 다르게 구현된 항목 ]
- Whisper 기본 모델이 원래 `large-v3`로 진행되다가 시스템 부하 때문에 현재 `medium`으로 낮춰짐. 이유: Mac Mini M4 16GB에서 `large-v3`가 과부하였고, `medium`이 실제 테스트에서 품질/속도 균형이 더 적절했음.
- MP3 다운로드는 “수강일람 방식”이 기본으로 구현됐지만, 실패 대비용으로 직접 POST 다운로드와 기존 네트워크/비디오 추출 fallback을 삭제하지 않고 유지함.
- 전사 결과와 노트 결과는 “24개 전체 완료”가 아니라 같은 강의(`subj_01/w02/lec3`)에 대해 `large-v3` 1개, `medium` 1개 변형 결과가 남아 있음.
- `config/note_prompt.md`는 요청한 수준으로 크게 재설계되지 않았고, 핵심 확장은 `modules/note_generator.js` 내부 프롬프트 조합 로직에서 처리됨.
- 텔레그램 `"상태"`, `"재시작"` 처리는 구현됐지만, 활성 `config/settings.json`에서 키워드를 읽는 방식이 아니라 코드상 문자열 비교로 처리됨.

[ 누락된 항목 ]
- `modules/notion_uploader.js`
- `modules/calendar_sync.js`
- `scripts/collect_notices.js`
- Notion 실제 업로드 테스트
- Google OAuth 완료 및 `data/google_token.json`
- Google Calendar 테스트 이벤트 생성/삭제
- 공지사항 수집 실행 및 Notion/Calendar 통합 실행
- verifyCompletion 수정 후 전체 재실행 검증
- 전 강의 24개 Whisper 전사 완료
- 전 강의 24개 노트 생성 완료

[ 발견된 문제점 ]
- 루트 `settings.json`과 `config/settings.json`이 서로 다름. URL, Whisper 모델/배치값, 텔레그램 키워드 등이 충돌 가능.
- 시스템 `python3`에는 `torch`, `whisper`가 없고 `.venv`에만 설치돼 있음. 실행 문서/운영 방식이 이를 명시해야 함.
- Whisper 백그라운드 처리 방식은 여러 차례 불안정했고, 현재 전체 24개 배치 완료 상태가 아님.
- `data/transcripts/`는 디렉토리 구조만 8과목 준비돼 있고 실제 JSON은 2개뿐임.
- `data/notes/`도 실제 생성은 2개뿐임.
- 문서에는 구현 예정 항목(Notion/Calendar/공지수집)이 실제 구현된 것처럼 보일 수 있음.
- 빈 selector 2개가 남아 있음: `config/selectors.json:50`, `config/selectors.json:72`.

[ 다음으로 해야 할 작업 (우선순위 순) ]
1. `medium` 모델 기준으로 Whisper 24개 전사 배치를 안정적으로 다시 구성하고 끝까지 완료
2. 생성된 transcript 기준으로 24개 노트 생성 배치 실행
3. 루트 `settings.json`와 `config/settings.json` 중 하나로 정리하고 충돌 제거
4. `verifyCompletion` 수정 후 `scripts/play_lectures.js` 실제 재실행 검증
5. `modules/notion_uploader.js` 구현 + 실제 업로드 테스트
6. `modules/calendar_sync.js` 구현 + OAuth 완료 + 테스트 이벤트 검증
7. `scripts/collect_notices.js` 구현 + 공지 수집/Notion/Calendar 통합
8. 문서(`CLAUDE.md`, `agent.md`, `docs/PRD_TDD_REFERENCE.md`)를 실제 구현 상태에 맞게 정리

추가 확인 메모
- MP3 파일 수: 24개
- ffprobe 정상: 24개
- 전사 JSON 수: 2개
- 노트 파일 수: 2개
- `data/state.json`의 완료 강의 수: 21개
