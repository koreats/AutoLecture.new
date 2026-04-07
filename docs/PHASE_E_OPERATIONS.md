# Phase E Operations

## Overview

Phase E solves quiz/exam screenshots with local OCR first and course-grounded retrieval only.

Core paths:

- Session root: `data/exam_sessions/<session_id>/`
- OCR helper: `scripts/ocr_exam_image.py`
- Solver CLI: `scripts/solve_exam_questions.js`
- Repo-local skill: `skills/exam-solver/SKILL.md`

## Input Modes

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

## Session Outputs

Each run writes under `data/exam_sessions/<session_id>/`:

- `inputs/`
- `ocr/ocr_results.json`
- `parsed_questions.json`
- `retrieval.json`
- `answers.json`
- `answers.md`

## Grounding Priority

Default retrieval order:

1. `data/notes/...`
2. `data/materials_history.json` and extracted material text
3. `data/notices_history.json` and attachment summaries

Web use is disabled by default and should remain off unless explicitly enabled.

## Confidence Rules

- `✅ 확실` — strong evidence from local course materials
- `⚠️ 불확실` — partial evidence or interpretation needed
- `❓ 근거 부족` — course materials do not support a confident answer

If evidence is insufficient, the solver must say the answer is not confirmed by course materials.

## Parsing Rules

- OCR is local-first via `pytesseract`
- Question number, body, and options are parsed into structured JSON
- Up to 30 questions are processed per run
- If OCR is weak, the pipeline continues with warnings rather than aborting

## Validation Checklist

- `npm run test:config`
- `node --check modules/exam_solver.js`
- `node --check scripts/solve_exam_questions.js`
- `.venv/bin/python3 -m py_compile scripts/extract_text.py`
- `.venv/bin/python3 -m py_compile scripts/ocr_exam_image.py`
- synthetic single-question image smoke
- synthetic multi-question batch smoke
- synthetic unknown-question smoke
- retrieval smoke
- answer formatting smoke
- max-question limit smoke

## User Approval Checkpoints

Ask and stop when any of these real-world steps are needed:

- real sample-image validation with user-provided screenshots
- live channel response test
- actual Telegram/OpenClaw production response approval

Ask only the immediate next manual step, for example:

- send 1-3 non-sensitive sample exam screenshots
- approve one live image-response smoke
