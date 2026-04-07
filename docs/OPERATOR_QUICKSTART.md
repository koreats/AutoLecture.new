# Operator Quickstart

## Current Status

- Planned scope `Phase A` through `Phase E` is implemented.
- This repo is in operational maintenance mode, not feature-build mode.

## Most Used Commands

### Weekly Orchestrator

```bash
node modules/orchestrator.js
```

Dry-run:

```bash
node modules/orchestrator.js --dry-run=true
```

Specific week:

```bash
node modules/orchestrator.js --week=5
```

### Notice Collection

```bash
node scripts/collect_notices.js
```

Non-destructive cached smoke:

```bash
node scripts/collect_notices.js --input-cache=data/temp/notice_smoke_fixture.json --drive-mode=dry-run --calendar-write=false --notion-write=false --send-telegram=false --history-write=false
```

### Materials Collection

```bash
node scripts/collect_materials.js
```

Dry-run:

```bash
node scripts/collect_materials.js --dry-run=true
```

### Report Workflow

List topic candidates:

```bash
node scripts/generate_report_draft.js --subject-id=subj_01 --list-topics=true
```

Generate local draft after topic selection:

```bash
node scripts/generate_report_draft.js --subject-id=subj_01 --input-cache=data/temp/report_topic_selection_subj01.json --student-id=20260000 --student-name="홍길동" --professor-name="홍길동 교수" --submission-date=2026-03-25
```

Telegram document dry-run:

```bash
node scripts/generate_report_draft.js --subject-id=subj_01 --input-cache=data/temp/report_topic_selection_subj01.json --use-sample-metadata=true --draft-mode=telegram --send-telegram=true --dry-run=true
```

### Exam Solver

Single image:

```bash
node scripts/solve_exam_questions.js --subject-id=subj_01 --image=path/to/question.png
```

Directory batch:

```bash
node scripts/solve_exam_questions.js --subject-id=subj_01 --input-dir=path/to/images
```

Cache replay:

```bash
node scripts/solve_exam_questions.js --subject-id=subj_01 --input-cache=data/temp/exam_cache.json
```

## Key Data Paths

- state: `data/state.json`
- weekly reports: `data/reports/`
- notice history: `data/notices_history.json`
- notice attachments: `data/notice_attachments/`
- materials history: `data/materials_history.json`
- materials: `data/materials/`
- report topics: `data/report_topics/`
- report research: `data/report_research/`
- report drafts: `data/report_drafts/`
- exam sessions: `data/exam_sessions/`
- logs: `data/logs/`

## Approval Gates

Always stop and ask before:

- real KCU login or live scrape when manual action is required
- real Google Drive write verification
- real Notion write verification
- real Telegram message or document send
- real report generation when required metadata is missing
- live exam/image response tests in production channels
- any external cleanup or deletion

## First Files To Check During Trouble

- runtime state: `data/state.json`
- latest weekly report: `data/reports/latest_weekly_report.json`
- latest notice summary: `data/reports/latest_notice_summary.json`
- latest materials summary: `data/reports/latest_materials_summary.json`
- orchestrator log: `data/logs/orchestrator_YYYY-MM-DD.jsonl`
- telegram sends log: `data/logs/telegram_sends.jsonl`
- active runtime rules: `.openclaw/agents/autolecture/agent/agent.md`

## Never Do This Impulsively

- do not delete Drive / Notion / Telegram smoke artifacts without approval
- do not run real Telegram sends as a substitute for dry-run
- do not invent report metadata or exam answers without grounded evidence
- do not enable web search for exam solving unless explicitly requested
