#!/usr/bin/env python3
import glob
import json
import os
import subprocess
import sys
import time
from pathlib import Path

WORKDIR = Path('/Volumes/ex_ssd/Projects/autolecture')
STATE_PATH = WORKDIR / 'data/state.json'
NOTICE_SUMMARY = WORKDIR / 'data/reports/latest_notice_summary.json'
MATERIALS_SUMMARY = WORKDIR / 'data/reports/latest_materials_summary.json'
PID_PATH = WORKDIR / 'data/week5_progress_reporter.pid'
STATUS_PATH = WORKDIR / 'data/week5_progress_reporter_status.json'
CHANNEL = 'telegram'
TARGET = '1435329826'
INTERVAL = 1800


def count(pattern: str) -> int:
    return len(glob.glob(str(WORKDIR / pattern)))


def load_json(path: Path):
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except Exception:
        return None


def has_orchestrator() -> bool:
    try:
        result = subprocess.run(
            ["pgrep", "-f", "node modules/orchestrator.js"],
            capture_output=True,
            text=True,
            cwd=str(WORKDIR),
            timeout=5,
        )
        return result.returncode == 0 and bool(result.stdout.strip())
    except Exception:
        return False


def build_snapshot():
    state = load_json(STATE_PATH) or {}
    snapshot = {
        'audio': count('data/audio/subj_*/w05/lec*.mp3'),
        'transcripts': count('data/transcripts/subj_*/w05/lec*.json'),
        'notes': count('data/notes/subj_*/w05/lec*.md'),
        'stage': state.get('current_stage'),
        'status': state.get('status'),
        'last_error': state.get('last_error'),
        'updated_at': state.get('updated_at'),
        'notice_summary_exists': NOTICE_SUMMARY.exists(),
        'materials_summary_exists': MATERIALS_SUMMARY.exists(),
        'orchestrator_running': has_orchestrator(),
    }
    return snapshot


def is_complete(snapshot):
    return (
        snapshot['audio'] >= 24
        and snapshot['transcripts'] >= 24
        and snapshot['notes'] >= 24
        and snapshot['notice_summary_exists']
        and snapshot['materials_summary_exists']
        and not snapshot['orchestrator_running']
    )


def summary_text(snapshot, final=False):
    lines = []
    if final:
        lines.append('✅ AutoLecture week5 후속 작업 완료')
    else:
        lines.append('⏰ AutoLecture week5 진행상황')
    lines.append(f"- 단계: {snapshot['stage'] or 'unknown'} / 상태: {snapshot['status'] or 'unknown'}")
    lines.append(f"- 산출물: audio {snapshot['audio']} / transcripts {snapshot['transcripts']} / notes {snapshot['notes']}")
    lines.append(f"- 공지요약: {'있음' if snapshot['notice_summary_exists'] else '없음'} / 자료요약: {'있음' if snapshot['materials_summary_exists'] else '없음'}")
    lines.append(f"- 오케스트레이터 실행 중: {'예' if snapshot['orchestrator_running'] else '아니오'}")
    if snapshot.get('last_error'):
        lines.append(f"- 최근 오류: {snapshot['last_error']}")
    if snapshot.get('updated_at'):
        lines.append(f"- 상태 갱신: {snapshot['updated_at']}")
    if final:
        lines.append('- 30분 자동 알림을 종료합니다.')
    return '\n'.join(lines)


def send_message(text: str):
    subprocess.run(
        [
            'openclaw', 'message', 'send',
            '--channel', CHANNEL,
            '--target', TARGET,
            '--message', text,
        ],
        cwd=str(WORKDIR),
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )


def save_status(snapshot):
    STATUS_PATH.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding='utf-8')


def already_running():
    if not PID_PATH.exists():
        return False
    try:
        pid = int(PID_PATH.read_text().strip())
        os.kill(pid, 0)
        return True
    except Exception:
        return False


def main():
    if already_running():
        print('already running')
        return 0
    PID_PATH.parent.mkdir(parents=True, exist_ok=True)
    PID_PATH.write_text(str(os.getpid()), encoding='utf-8')
    last_sent = None
    try:
        while True:
            snapshot = build_snapshot()
            save_status(snapshot)
            final = is_complete(snapshot)
            text = summary_text(snapshot, final=final)
            if text != last_sent:
                send_message(text)
                last_sent = text
            if final:
                break
            time.sleep(INTERVAL)
    finally:
        try:
            PID_PATH.unlink(missing_ok=True)
        except Exception:
            pass
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
