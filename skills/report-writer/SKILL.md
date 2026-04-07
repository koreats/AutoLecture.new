# Report Writer Skill

## Purpose

Generate a university-style report draft for AutoLecture using local notes, materials, notices, and optional web references.

## Inputs

- `subject_id`
- `topic_id` or explicit topic title
- Student metadata for final drafts:
  - student id
  - student name
  - professor name
  - submission date
- Optional web URLs for extra references
- Draft mode: `local` or `telegram`

## Topic Selection Flow

1. Read topic candidates from local sources first.
2. Show the user candidate title, subject, rationale, source count, and difficulty.
3. Wait for the user to choose a topic before generating a real draft.
4. Do not guess a user-facing final topic if the choice is still open.

## Research Flow

1. Collect local lecture notes.
2. Collect indexed lecture materials.
3. Collect relevant notices and attachment summaries.
4. Optionally fetch web references only when local sources are insufficient or explicitly requested.
5. Persist the research bundle as JSON so retries stay reproducible.

## Draft Generation Flow

1. Build a topic outline from the selected topic and research bundle.
2. Generate structured report content with introduction, body sections, and conclusion.
3. Format references in an APA-like bibliography structure.
4. Export markdown/JSON intermediates and a final `.docx` draft.

## Telegram Approval Rule

- Never send a generated report file to Telegram without explicit user approval.
- Local draft generation is allowed without approval.
- If `draft-mode=telegram` is requested but approval is missing, stop with an `awaiting_send_approval` state.

## Output Paths

- Drafts: `data/report_drafts/`
- Research bundles: `data/report_research/`
- Topic caches: `data/report_topics/`

## Commands

- List topics:
  - `node scripts/generate_report_draft.js --subject-id=subj_01 --list-topics=true`
- Generate a local draft:
  - `node scripts/generate_report_draft.js --subject-id=subj_01 --topic-id=... --topic="..." --student-id=... --student-name=... --professor-name=... --submission-date=YYYY-MM-DD`
- Telegram dry-run:
  - `node scripts/generate_report_draft.js --subject-id=subj_01 --topic-id=... --topic="..." --use-sample-metadata=true --draft-mode=telegram --send-telegram=true --dry-run=true`
