# Phase B Operations

## Attachment Storage Layout

Notice attachments are stored under:

```text
data/notice_attachments/<subject_id>/<notice_key>/
  original/
  extracted/
```

- `original/` keeps downloaded source files.
- `extracted/` keeps extracted text (`.txt`) plus extraction metadata (`.json`).
- `notice_key` is a stable ASCII key based on notice id, date, and title hash.

## Attachment Processing Flow

`scripts/collect_notices.js` now performs this pipeline for each newly collected notice:

1. Detect attachment links from the notice detail page.
2. Download each file into `original/`.
3. Call `.venv/bin/python3` or the same virtualenv Python for `scripts/extract_text.py`.
4. Run LLM summarization on extracted text with truncation.
5. Upload the original file to Google Drive during real notice runs.
6. Store attachment states in `data/notices_history.json`.

## Failure Handling

- Unsupported or failed extraction does not stop notice processing.
- Empty extraction results are recorded as `empty` and summarized with fallback text.
- LLM failures fall back to extracted preview text plus metadata.
- Drive upload failures are recorded per attachment and do not abort the notice run.

## Drive Upload Behavior

- Root folder uses `settings.google_drive.root_folder_name`.
- Notice attachments use `settings.notice_attachments.drive_folder_path`.
- Effective folder shape is:

```text
AutoLecture/공지 첨부파일/<과목명>/<notice_key>/
```

- Existing history prevents duplicate uploads on later runs.
- Local smoke tests should use attachment processing with `driveMode: "dry-run"` to avoid network mutation.

## User Action When External Verification Is Required

Do not continue automatically when a real external step is required.

Ask the user for exactly one next step if any of these happen:

- Google Drive scope is missing and reauthorization is required.
- Google Drive API is disabled in Google Cloud.
- Real KCU notice download, real Notion write, real Drive write, or real Telegram verification is required.

When blocked, ask only the immediate manual step, for example:

- approve the OAuth URL and send back the auth code
- enable the Google Drive API in Google Cloud
- approve one real external verification run
