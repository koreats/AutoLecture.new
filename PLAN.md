# AutoLecture 병렬 실행 안정화 최종 계획서

## 요약
- 실행 모델을 `강의 재생 레인`과 `보조 작업 레인`의 2레인으로 재구성한다.
- 동시성 규칙은 고정한다. 허용되는 병렬 실행은 `강의 재생 1개 + 보조 작업 1개`뿐이며, 보조 작업끼리는 절대 동시 실행하지 않는다.
- 재생 중에는 `MP3 다운로드 -> Whisper -> 노트 생성/Notion 업로드 -> 공지 수집 -> 강의자료 수집`을 worker 레인에서 순차적으로 겹쳐 실행한다.
- 브라우저는 `playback`과 `worker` 프로필로 완전히 분리하고, 인증은 `playback` 레인만 대화형 로그인할 수 있게 고정한다.
- 코드나 설정을 바꾸기 전, 프로젝트 폴더 안에 백업 스냅샷을 먼저 만들고, 여기에 OpenClaw autolecture 에이전트 설정과 Telegram 관련 설정까지 포함한다.

## 아키텍처 다이어그램
```text
login → ┌─ playback lane                                  ─┐ → verify → cleanup
        └─ worker: download → whisper → notes → 공지 → 자료 ─┘
```

## 구현 변경
- 변경 작업 시작 전에 재사용 가능한 백업 스크립트 또는 백업 매니저를 추가한다. 백업 경로는 `data/backups/pre-parallelization/<timestamp>/`로 고정하고, `manifest.json`에 원본 경로, 복사 경로, SHA-256, 백업 시각을 기록한다.
- 백업 대상은 최소한 `config/settings.json`, `data/cookies.json`, `data/state.json`, 기존 `data/browser_profile/`, 이번 작업으로 수정할 소스 파일, 그리고 외부 운영 파일 전부를 포함한다. 외부 운영 파일은 `/Users/aimac/.openclaw/agents/autolecture/agent/agent.md`, `/Users/aimac/.openclaw/agents/autolecture/agent/auth-profiles.json`, `/Users/aimac/.openclaw/agents/autolecture/agent/models.json`, `/Users/aimac/.agents/skills/autolecture/SKILL.md`, `/Users/aimac/Library/LaunchAgents/com.autolecture.scheduler.plist`, `/Users/aimac/.local/bin/autolecture-launchd-runner.js`, `/Users/aimac/.local/bin/autolecture-launchd-wrapper.sh`로 고정한다.
- 런타임 브라우저 구조를 단일 `data/browser_profile`에서 `data/browser_profiles/playback/`와 `data/browser_profiles/worker/`로 분리한다. 락 파일도 `playback.lock`, `worker.lock`으로 분리한다. 첫 실행 시 기존 `data/browser_profile/`는 백업 후 두 신규 프로필의 시드로 복사하고, 이후에는 더 이상 런타임에서 쓰지 않는다.
- 인증 코디네이터를 도입한다. 쿠키의 정본은 계속 `data/cookies.json`으로 유지하고, `playback` 레인만 `login.main()`을 호출할 수 있다. `worker` 레인은 인증 실패 시 스스로 로그인하지 않고 인증 코디네이터가 갱신을 끝낼 때까지 대기한 뒤 브라우저 컨텍스트를 다시 열어 쿠키를 재주입한다.
- `ensureAuthenticatedSession(options)`는 `profileKey: "playback" | "worker"`와 `owner: "playback" | "worker"`를 받도록 바꾸고, `login.main(options)`도 `profileDir`, `cookiesPath`, `owner`를 받도록 바꾼다. 기본 owner는 `playback`으로 고정한다.
- 오케스트레이터는 내부적으로 2레인 스케줄러로 바꾼다. `playback`이 시작되면 즉시 `worker` 큐도 시작하고, `worker` 큐의 순서는 `download_audio`, `whisper`, `notes`, `notices`, `materials`로 고정한다. 작업 단위는 과목별 분할이 아니라 주차 단위 전체 작업으로 유지해 v1 복잡도를 제한한다.
- `whisper`와 `notes`는 `download_audio` 직후 worker 레인 안에서 실행한다. 별도의 post-processing stage로 분리하지 않으며, `playback` 레인이 끝날 때까지 대기하지 않는다.
- 강의 재생의 병목을 직접 줄인다. 현재처럼 강의마다 과목방을 다시 여는 구조를 없애고, 과목당 한 번만 진입해서 주차를 선택한 뒤 3개 강의를 같은 화면에서 연속 처리한다. 과목 재진입은 세션 만료, 재시도, 복구 상황에서만 허용한다.
- 최종 검증은 유지하되, 가능한 경우 현재 과목 화면을 재사용해서 확인한 뒤 다음 과목으로 넘어가도록 바꾼다. 불필요한 대시보드 복귀와 과목 재클릭을 줄여 재생 레인의 순수 탐색 오버헤드를 최소화한다.
- 상태 모델은 구조화하되 하위 호환을 유지한다. `overall`, `playback`, `worker`, `artifacts` 객체를 추가하고, 기존 `status`, `current_stage`, `current_subject`, `current_lecture`, `current_week`, `last_error`는 계속 채워서 기존 상태 조회 소비자를 깨지 않게 한다.
- 로그와 리포트는 레인 중심으로 확장한다. 각 단계 로그에 `lane`, `started_at`, `ended_at`, `elapsed_ms`, `auth_refresh_count`, `wait_reason`를 남기고, 최종 리포트에는 `실제 겹친 구간`, `보조 큐 실행 순서`, `인증 대기 여부`, `프로필 락 대기 여부`, `부분 성공/완전 실패`를 명확히 구분해 기록한다.
- Telegram 명령어 표면은 바꾸지 않는다. 대신 `상태`와 최종 리포트의 표현만 2레인 구조에 맞게 보강한다. 별도의 새 명령어는 추가하지 않는다.

## 인터페이스 및 기본값
- `runOrchestrator()`의 CLI 진입점과 `--week`, `--dry-run` 인자는 그대로 유지한다.
- 내부 실행 순서는 `playback` 진입 직후 `worker` 큐 시작, `download_audio -> whisper -> notes -> notices -> materials` 순차 실행, 이후 `verify -> cleanup` 순으로 고정한다.
- `cleanupWeekArtifacts()`는 `playback 종료`, `worker 큐 종료`, `notes 완료`, `verify 성공` 이후에만 호출되도록 고정한다.
- `worker` 레인은 절대로 `playback` 프로필을 열지 않는다. `playback` 레인도 `worker` 프로필을 열지 않는다.
- 기존 `data/cookies.json`은 정본으로 유지하고, 기존 `data/browser_profile/`는 백업 및 초기 마이그레이션 시드로만 사용한다.
- v1에서는 `Whisper`와 `노트 생성` 내부 병렬화, 과목 단위 작업 분할, 사용률 기반 동적 스케줄링은 도입하지 않는다.

## 테스트 계획
- 자동 테스트는 백업 manifest 생성, 외부 설정 파일 백업 포함 여부, 레거시 프로필 마이그레이션, 인증 락 직렬화, `worker` 큐 직렬화, 구조화 상태의 하위 호환, 과목당 1회 진입 재생 루프, 로그/리포트 스키마를 검증한다.
- 수동 시나리오 1은 이미 수강 완료된 주차다. 로그에서 `playback`과 `worker`가 실제로 겹치고, `worker` 단계끼리는 서로 겹치지 않으며, 프로필 락 타임아웃이 없는지 확인한다.
- 수동 시나리오 2는 실제 재생이 필요한 주차다. 재생 중 `download_audio -> whisper -> notes -> notices -> materials`가 worker 레인에서 순서대로 진행되고, worker 단계끼리는 서로 겹치지 않는지 확인한다.
- 수동 시나리오 3은 쿠키 만료 상태다. `worker` 레인이 대화형 로그인을 시도하지 않고, `playback` 레인에서만 카카오 인증이 발생하며, 인증 후 `worker`가 새 쿠키로 정상 복귀하는지 확인한다.
- 수동 시나리오 4는 `worker` 단계 중 실패다. `worker` 컨텍스트만 재생성되고 `playback`은 계속 살아 있으며, 최종 리포트가 `partial`과 `failed`를 구분하는지 확인한다.
- 수동 시나리오 5는 텔레그램 상태 조회다. 기존 명령으로 현재 주차, 재생 위치, 현재 보조 작업, 큐 남은 작업, 마지막 에러가 모두 읽히는지 확인한다.
- 수동 시나리오 6은 정리 단계다. 노트 업로드가 확인된 산출물만 삭제되고, 재시도 대상 MP3는 남는지 확인한다.
- 수용 기준은 `공유 프로필 사용 제거`, `보조 작업 상호 동시 실행 0건`, `재생 중 최소 1개 보조 작업 겹침`, `백업 폴더 선생성`, `기존 상태 조회/주간 실행 흐름 유지`다.

## 가정 및 기본 결정
- 이번 구현의 목적은 안정적인 2레인 병렬화와 병목 제거이며, 외부 OpenClaw 에이전트 설정이나 Telegram 명령 체계 자체를 재설계하지 않는다.
- Telegram 봇 설정 백업은 `config/settings.json`을 기준으로 처리하고, OpenClaw autolecture 에이전트 관련 외부 설정은 위에 적은 외부 파일 목록 전체를 백업 대상으로 본다.
- v1의 핵심 시간 단축은 `재생 중 보조 작업 겹치기`와 `강의마다 과목방 재진입 제거` 두 축으로 달성한다.
- `data/browser_profile/`가 비어 있거나 손상돼 있으면 백업만 남기고 신규 `playback`/`worker` 프로필은 빈 상태로 생성한 뒤 `playback` 레인의 로그인 흐름으로 다시 인증한다.
- 구현 중 어떤 설정 파일이나 외부 운영 파일을 실제로 수정하게 되더라도, 수정 시작 전에 반드시 프로젝트 내부 백업 스냅샷이 먼저 생성돼 있어야 한다.
