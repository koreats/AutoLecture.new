# Phase A Operations

## `scripts/extract_text.py`

Run with the project virtualenv:

```bash
.venv/bin/python scripts/extract_text.py path/to/file.pdf --pretty
```

Supported inputs:

- `.hwp` via `pyhwp` (`hwp5txt`)
- `.pdf` via `pdfplumber`
- `.docx` via `python-docx`
- `.pptx` via `python-pptx`
- `.txt`, `.md` passthrough

Notes:

- The script prints JSON to stdout and exits non-zero on failure.
- Temporary OCR artifacts are limited to `data/temp/extract_text` and cleaned after each run.
- PDF OCR fallback runs only when embedded text is empty or too weak.
- OCR fallback depends on local `tesseract` and Poppler availability.

Disable OCR fallback explicitly:

```bash
.venv/bin/python scripts/extract_text.py path/to/file.pdf --no-ocr
```

Install local OCR system dependencies on macOS if needed:

```bash
brew install tesseract poppler tesseract-lang
tesseract --version
pdftoppm -v
tesseract --list-langs | grep -E '^(eng|kor)$'
```

## Google Drive OAuth and Smoke Checks

Generate a combined Calendar + Drive auth URL:

```bash
node modules/drive_uploader.js auth-url
```

This prints a single manual next step and the follow-up command for code exchange.

Exchange an OAuth code:

```bash
node modules/drive_uploader.js auth-code --code=YOUR_CODE
```

Run a read-only Drive smoke check:

```bash
node modules/drive_uploader.js smoke
```

Preview an upload without mutating Drive:

```bash
node modules/drive_uploader.js upload --file=data/reports/latest_notice_summary.json --folder="공지 첨부파일" --dry-run=true
```

## Drive Reauthorization

If `data/google_token.json` was issued before Drive scope was added, Drive commands fail with a scope error.

Fix:

1. Run `node modules/drive_uploader.js auth-url`
2. Open the URL and approve Drive access
3. Run `node modules/drive_uploader.js auth-code --code=...`

The shared token file is reused by Calendar and Drive, so reauthorization adds Drive scope while preserving the existing Calendar scope.
After `auth-url` is available, the remaining user action is a single approval in the browser plus pasting the returned code once.

## If Google Drive API Is Disabled

Drive commands report a manual action error if the Google Drive API is not enabled in Google Cloud.

Manual fix:

1. Open `https://console.cloud.google.com/apis/library/drive.googleapis.com`
2. Enable Google Drive API for the OAuth project
3. Retry the smoke check or upload command

## HWP Smoke Testing Note

The repository does not ship a local `.hwp` fixture. For smoke tests, use a temporary external sample only under `data/temp/extract_text/` and do not commit it.
