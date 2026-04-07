#!/usr/bin/env python3
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

WORKDIR = Path('/Volumes/ex_ssd/Projects/autolecture')
PID_PATH = WORKDIR / 'data/calendar_deadline_reminder.pid'
STATE_PATH = WORKDIR / 'data/calendar_deadline_reminder_state.json'
STATUS_PATH = WORKDIR / 'data/calendar_deadline_reminder_status.json'
CHANNEL = 'telegram'
TARGET = '1435329826'
CALENDAR_ID = 'b8ea63b3c4fed54008f920dc83da73a7f0fd49cef77c053bc84318ba1b278474@group.calendar.google.com'
CHECK_INTERVAL_SECONDS = 3600
SEOUL = timezone(timedelta(hours=9))
REMIND_DAYS = {3, 2, 1, 0}


def run_node(js: str) -> str:
    result = subprocess.run(
        ['node', '-e', js],
        cwd=str(WORKDIR),
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip() or 'node command failed')
    return result.stdout


def fetch_events():
    js = f"""
const cal = require('./modules/calendar_sync.js');
(async()=>{{
  const events = await cal.listUpcomingEvents(200, {{ calendarId: '{CALENDAR_ID}' }});
  console.log(JSON.stringify(events.map(e => ({{
    id: e.id,
    summary: e.summary,
    start: e.start?.dateTime || e.start?.date || null,
    end: e.end?.dateTime || e.end?.date || null,
    description: e.description || ''
  }}))));
}})().catch(err => {{ console.error(String(err && err.stack || err)); process.exit(1); }});
"""
    raw = run_node(js)
    return json.loads(raw)


def parse_deadline(event):
    end = event.get('end')
    start = event.get('start')
    if not end and not start:
        return None
    if end and 'T' not in end:
        # Google all-day end date is exclusive
        d = datetime.fromisoformat(end).date() - timedelta(days=1)
        return d
    if end and 'T' in end:
        return datetime.fromisoformat(end.replace('Z', '+00:00')).astimezone(SEOUL).date()
    if start and 'T' not in start:
        return datetime.fromisoformat(start).date()
    return datetime.fromisoformat(start.replace('Z', '+00:00')).astimezone(SEOUL).date()


def load_json(path: Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except Exception:
        return default


def save_json(path: Path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')


def send_message(text: str):
    subprocess.run(
        ['openclaw', 'message', 'send', '--channel', CHANNEL, '--target', TARGET, '--message', text],
        cwd=str(WORKDIR),
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def already_running():
    if not PID_PATH.exists():
        return False
    try:
        pid = int(PID_PATH.read_text().strip())
        os.kill(pid, 0)
        return True
    except Exception:
        return False


def build_message(event, days_left, deadline_date):
    summary = event.get('summary') or '일정'
    if days_left == 0:
        lead = '⏰ 마감 0일 전 입니다.'
    else:
        lead = f'⏰ 마감 {days_left}일 전 입니다.'
    return '\n'.join([
        lead,
        f'- 일정: {summary}',
        f'- 마감일: {deadline_date.isoformat()}',
    ])


def main():
    if already_running():
        print('already running')
        return 0
    PID_PATH.parent.mkdir(parents=True, exist_ok=True)
    PID_PATH.write_text(str(os.getpid()), encoding='utf-8')
    state = load_json(STATE_PATH, {'sent': {}})
    try:
        while True:
            today = datetime.now(SEOUL).date()
            events = fetch_events()
            sent = state.setdefault('sent', {})
            sent_today = []
            for event in events:
                deadline = parse_deadline(event)
                if not deadline:
                    continue
                days_left = (deadline - today).days
                if days_left not in REMIND_DAYS:
                    continue
                key = f"{event.get('id')}|{today.isoformat()}"
                if sent.get(key):
                    continue
                msg = build_message(event, days_left, deadline)
                send_message(msg)
                sent[key] = {
                    'event_id': event.get('id'),
                    'summary': event.get('summary'),
                    'days_left': days_left,
                    'sent_at': datetime.now(SEOUL).isoformat(),
                }
                sent_today.append(sent[key])
            save_json(STATE_PATH, state)
            save_json(STATUS_PATH, {
                'checked_at': datetime.now(SEOUL).isoformat(),
                'today': today.isoformat(),
                'events_seen': len(events),
                'sent_today_count': len(sent_today),
                'sent_today': sent_today,
            })
            time.sleep(CHECK_INTERVAL_SECONDS)
    finally:
        try:
            PID_PATH.unlink(missing_ok=True)
        except Exception:
            pass
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
