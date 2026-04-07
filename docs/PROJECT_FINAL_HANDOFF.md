# Project Final Handoff

## Overview

AutoLecture is a KCU learning automation workspace for:

- weekly lecture playback orchestration
- transcript and note generation
- notice collection with attachment processing
- materials-room collection and indexing
- grounded report draft generation
- OCR-first exam question solving

The planned scope through Phase E is implemented.

## Completed Scope

### Phase A

- `scripts/extract_text.py` multi-format text extraction
- Google Drive OAuth and upload dry-run/smoke path
- extraction OCR fallback for weak PDFs

### Phase B

- notice attachment detection and download
- attachment extraction and LLM summarization
- Drive upload integration for notice attachments
- Notion notice enrichment with attachment sections
- Telegram notice alerts with attachment summaries

### Phase C

- KCU materials-room collection
- material indexing from extracted text
- Notion `📚 강의자료` publishing
- weekly materials stage in orchestrator
- initial bulk materials run path

### Phase D

- report topic candidate generation
- research bundle generation from notes/materials/notices
- DOCX report template and draft generator
- Telegram document dry-run/send path for reports

### Phase E

- OCR-first exam solver
- grounded retrieval from notes/materials/notices
- confidence-gated answering (`✅ / ⚠️ / ❓`)
- up to 30-question batch processing

## Main Entrypoints

- weekly orchestrator: `node modules/orchestrator.js`
- notice collection: `node scripts/collect_notices.js`
- materials collection: `node scripts/collect_materials.js`
- report draft generation: `node scripts/generate_report_draft.js`
- exam solving: `node scripts/solve_exam_questions.js`
- Drive auth/smoke/upload: `node modules/drive_uploader.js ...`

## Data Layout

- notes: `data/notes/`
- transcripts: `data/transcripts/`
- notices: `data/notices_history.json`
- notice attachments: `data/notice_attachments/`
- materials: `data/materials/`
- materials history: `data/materials_history.json`
- reports: `data/reports/`
- report topics: `data/report_topics/`
- report research: `data/report_research/`
- report drafts: `data/report_drafts/`
- exam sessions: `data/exam_sessions/`
- logs: `data/logs/`
- temp artifacts: `data/temp/`

## External Dependencies

- KCU portal and LMS
- Google Drive
- Google Calendar
- Notion API
- Telegram Bot API
- local `tesseract`

## Active Rule Files

- runtime agent rules: `.openclaw/agents/autolecture/agent/agent.md`
- repo skill summary: `skill.md`
- repo structure/context: `agent.md`
- repo-local skills:
  - `skills/report-writer/SKILL.md`
  - `skills/exam-solver/SKILL.md`

## Approval Gates

The agent should stop and ask before:

- KCU live login or real scrape if manual action is required
- real Google Drive write verification
- real Notion write verification
- real Telegram message/document send
- real report generation when required user metadata is missing
- real exam/image live-response tests in production channels

## Verified Items

- config validation
- syntax checks for core JS modules/scripts
- Python compile checks for extraction/OCR helpers
- Phase A extract + Drive dry-run regression
- Phase B cached notice attachment regression
- Phase C cached materials regression
- Phase D topic listing + draft generation + Telegram dry-run regression
- Phase E synthetic OCR/retrieval/formatting/max-limit regression
- real notice attachment smoke (KCU / Drive / Notion / Telegram)
- real materials smoke (KCU / Drive / Notion / history dedupe)
- real sample-image OCR smoke for exam solver

## Operational Notes

- `modules/orchestrator.js` includes the materials stage in reporting/order.
- Web retrieval is disabled by default for exam solving.
- Exam answers are grounded to local course data first and should abstain when evidence is weak.
- Report generation requires explicit metadata for real user-facing drafts.
- Telegram handler is send-oriented; incoming media automation is not the primary validated path.

## Remaining Optional Cleanup

- review and optionally remove smoke artifacts under `data/temp/`
- review and optionally clean externally created smoke artifacts in Drive, Notion, and Telegram
- optionally pin `settings.notion.materials_page_id` to the currently created materials root page ID

## Completion Standard

Project closure is acceptable when:

- A-E code paths remain regression-clean locally
- docs and runtime rules stay aligned with the repository
- approval-gated external actions remain explicit
- no reproducible blocking defect is present
