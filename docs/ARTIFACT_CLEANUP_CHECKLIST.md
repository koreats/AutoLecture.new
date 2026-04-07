# Artifact Cleanup Checklist

This document lists post-closeout cleanup candidates only.

Do not delete anything automatically.
External cleanup always requires user approval.

## Local Artifacts

### `data/temp/`

- Contains cached smoke outputs, fixture JSON, dry-run logs, and local validation files.
- Examples include notice/material/report/exam smoke results.
- Cleanup need: `선택`
- Approval needed before deletion: `아니오` for local-only files, but review first.

### `data/exam_sessions/`

- Contains OCR inputs, parsed questions, retrieval outputs, answers, and state files.
- Includes synthetic and real-image smoke session outputs.
- Cleanup need: `선택`
- Approval needed before deletion: `아니오` for local-only files, but review first.

### `data/report_drafts/`

- Contains generated `draft.json`, `draft.md`, `report.docx`, `state.json`, and optional send-result caches.
- Cleanup need: `선택`
- Approval needed before deletion: `아니오` for local-only files, but review first.

### `data/report_research/`

- Contains research bundles and topic selections used for reproducible report generation.
- Cleanup need: `선택`
- Approval needed before deletion: `아니오` for local-only files, but review first.

### `data/notice_attachments/` and `data/materials/`

- Contains downloaded source files and extracted text artifacts.
- Some entries are operational data, not only smoke data.
- Cleanup need: `필수 아님`
- Approval needed before deletion: `예`, if there is any doubt whether the content is still needed operationally.

### `sample image/`

- Contains user-provided exam sample images used for real-image smoke.
- Cleanup need: `선택`
- Approval needed before deletion: `예`

## External Artifacts

### Google Drive smoke files

- Notice/material smoke uploads may remain in Drive.
- Cleanup need: `선택`
- Approval needed before deletion: `예`

### Notion smoke pages / blocks

- Smoke verification created or updated notice/material/report-related pages.
- Cleanup need: `선택`
- Approval needed before deletion: `예`

### Telegram smoke messages

- Smoke runs sent real messages in earlier phases.
- Cleanup need: `선택`
- Approval needed before deletion: `예`

## Suggested Review Order

1. `data/temp/`
2. `data/exam_sessions/`
3. `data/report_drafts/`
4. `data/report_research/`
5. external Drive / Notion / Telegram artifacts

## Important Notes

- None of the items above block operation.
- All cleanup is optional unless storage/privacy policy requires it.
- If cleanup is requested later, ask for the immediate next approval before touching external systems.
