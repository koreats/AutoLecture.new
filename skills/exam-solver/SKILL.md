# Exam Solver Skill

## Purpose

Solve quiz and exam questions from screenshots or images using local OCR first and course-grounded evidence only.

## Inputs

- `subject_id`
- One image file or an image directory
- Optional cached OCR/question JSON
- Optional `allow-web=true` only when explicitly requested

## Grounding Priority

1. `data/notes/...`
2. `data/materials_history.json` and extracted material text
3. `data/notices_history.json` and attachment summaries
4. Web references only when explicitly enabled

## OCR Flow

1. Run local OCR through `scripts/ocr_exam_image.py`.
2. Keep OCR lines and parse question blocks.
3. If OCR is weak, continue with warnings instead of aborting.

## Answer Flow

1. Retrieve top evidence from local course sources.
2. Ask the model to answer using only the provided evidence.
3. If evidence is insufficient, return `❓ 근거 부족`.
4. Attach confidence icons and evidence snippets to every answer.

## Confidence Rules

- `✅ 확실` — strong local evidence, low ambiguity
- `⚠️ 불확실` — partial evidence or interpretation needed
- `❓ 근거 부족` — course materials do not support a confident answer

## Commands

- Single image:
  - `node scripts/solve_exam_questions.js --subject-id=subj_01 --image=path/to/image.png`
- Directory batch:
  - `node scripts/solve_exam_questions.js --subject-id=subj_01 --input-dir=path/to/images`
- Cache replay:
  - `node scripts/solve_exam_questions.js --subject-id=subj_01 --input-cache=data/temp/exam_cache.json`

## Approval Rule

- Local OCR/answer generation is allowed without approval.
- Real sample-image validation requires the user to provide sample images.
- Any live channel response or actual Telegram-based answer delivery requires explicit approval.
