# Assignment Writer Skill

## Purpose

Handle all document-style course assignments from notices and attachments, not just report-type tasks.

## Workflow

1. Discover assignment candidates by nearest due date.
2. Let the user choose a subject/assignment.
3. Show a structured assignment brief and confirm understanding.
4. Branch by assignment type:
   - `report`
   - `question_set`
   - `board_post`
   - `board_reply`
   - `participation_response`
   - `generic_document`
5. Resolve metadata defaults and ask only for missing values.
6. Produce a draft preview first when requested.
7. Create final `.docx` / `.hwpx` only after explicit confirmation.

## Rules

- Do not jump directly to topic/format questions before assignment brief confirmation.
- Do not treat question-set assignments as report tasks.
- Keep course materials as the primary evidence base.
- Use external research only as controlled enrichment.
- Avoid generic RTF fallback paths.
