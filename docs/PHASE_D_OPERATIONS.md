# Phase D Operations

## Overview

Phase D generates university-style report drafts from local AutoLecture data.

Core paths:

- Topic cache: `data/report_topics/`
- Research bundles: `data/report_research/`
- Draft outputs: `data/report_drafts/`
- Repo-local skill: `skills/report-writer/SKILL.md`

## Required Metadata For Real Drafts

Real user-facing drafts require all of these values:

- `subject_id`
- selected `topic_id` or topic title
- `student_id`
- `student_name`
- `professor_name`
- `submission_date`

If any field is missing, the workflow must stop and wait.

## Topic Selection Flow

Generate topic candidates first:

```bash
node scripts/generate_report_draft.js --subject-id=subj_01 --list-topics=true
```

The command writes candidate JSON and returns `selection_required: true` until the user chooses a topic.

## Draft Generation Flow

Local draft generation:

```bash
node scripts/generate_report_draft.js \
  --subject-id=subj_01 \
  --input-cache=data/temp/report_topic_selection_subj01.json \
  --student-id=20260000 \
  --student-name="홍길동" \
  --professor-name="홍길동 교수" \
  --submission-date=2026-03-25
```

Synthetic smoke with sample metadata:

```bash
node scripts/generate_report_draft.js \
  --subject-id=subj_01 \
  --input-cache=data/temp/report_topic_selection_subj01.json \
  --use-sample-metadata=true
```

Outputs:

- `draft.json`
- `draft.md`
- `report.docx`
- `state.json`

## DOCX Structure

The DOCX template includes:

- cover page
- table of contents field
- introduction/body/conclusion heading hierarchy
- bibliography section
- page number footer
- Korean-friendly fonts (`Malgun Gothic` / `Batang`)

## Telegram Send Rule

Telegram document sending is approval-gated.

Dry-run example:

```bash
node scripts/generate_report_draft.js \
  --subject-id=subj_01 \
  --input-cache=data/temp/report_topic_selection_subj01.json \
  --use-sample-metadata=true \
  --draft-mode=telegram \
  --send-telegram=true \
  --dry-run=true
```

Real send requires explicit user approval before running with `--send-telegram=true` and without `--dry-run=true`.

## Research Bundle Policy

The report workflow reads these local sources first:

- `data/notes/...`
- `data/materials_history.json`
- `data/notices_history.json`

Optional web references may be added via explicit URLs and are stored alongside the run bundle for reproducibility.

## Validation Checklist

- `npm run test:config`
- `node --check modules/report_template.js`
- `node --check modules/report_generator.js`
- `node --check scripts/generate_report_draft.js`
- `node --check modules/telegram_handler.js`
- `.venv/bin/python3 -m py_compile scripts/extract_text.py`
- topic candidate smoke
- research bundle + draft + DOCX smoke
- DOCX zip structure smoke
- Telegram document dry-run smoke
