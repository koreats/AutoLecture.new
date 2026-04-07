# Phase C Operations

## Material Storage Layout

Materials are stored under:

```text
data/materials/<subject_id>/<material_key>/
  original/
  extracted/
```

- `original/` stores downloaded source files from the LMS materials room.
- `extracted/` stores extracted text and extraction metadata for indexing.
- `data/materials_history.json` tracks dedupe, Drive upload status, and Notion publishing status.

## Material Collection Commands

Weekly-mode collection:

```bash
node scripts/collect_materials.js
```

Scoped dry-run or cache replay examples:

```bash
node scripts/collect_materials.js --dry-run=true
node scripts/collect_materials.js --subject-id=subj_08 --max-materials=1 --max-files=3 --drive-mode=skip --notion-write=false --history-write=false
node scripts/collect_materials.js --input-cache=data/temp/material_smoke.json --drive-mode=dry-run --notion-write=false
```

Initial bulk pass:

```bash
node scripts/collect_materials.js --mode=bulk --ignore-history=true
```

## Processing Flow

`scripts/collect_materials.js` performs this pipeline for each newly collected material:

1. Open the KCU materials room for each subject.
2. Scan rows and collect metadata.
3. Download one or more source files into `original/`.
4. Call `.venv/bin/python3` for `scripts/extract_text.py`.
5. Build a material index via `modules/material_indexer.js`.
6. Optionally upload originals to Google Drive.
7. Optionally publish material pages to Notion under `📚 강의자료`.

## Failure Handling

- Unsupported or failed extraction does not abort the entire material stage.
- Fallback indexes are written when extraction or LLM indexing is incomplete.
- Drive failures are recorded per file and do not stop local indexing.
- Notion failures should not erase local material history.

## Drive and Notion Layout

- Drive folder path defaults to `AutoLecture/강의자료/<과목명>/<material_key>/`.
- Notion root defaults to a child page named `📚 강의자료` under the main AutoLecture root unless `settings.notion.materials_page_id` is configured.
- Material pages are grouped by subject and rendered per material with summary, keywords, practical details, file list, and Drive links.

## User Approval Checkpoints

Ask and stop when any of these real-world steps are needed:

- Real KCU materials-room scrape or download
- Real Google Drive upload
- Real Notion material publish
- KCU/Kakao login or re-authentication

Ask only the immediate next manual step, for example:

- approve one real KCU materials-room smoke
- complete Kakao login and reply `인증완료`
- approve one real Drive upload for a material file
- approve one real Notion material publish
