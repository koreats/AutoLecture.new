#!/usr/bin/env python3

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from whisper_stt import (
    load_whisper_model,
    print_progress,
    resolve_device,
    save_payload,
    transcribe_with_loaded_model,
)


def collect_audio_files(audio_root: Path, week: int) -> list[Path]:
    return sorted(audio_root.glob(f"subj_*/w{week:02d}/lec*.mp3"))


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Batch transcribe week lecture MP3 files"
    )
    parser.add_argument("--audio-root", default="data/audio")
    parser.add_argument("--output-root", default="data/transcripts")
    parser.add_argument("--week", type=int, required=True)
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--language", default="ko")
    parser.add_argument("--device", default="mps")
    parser.add_argument("--batch-size", type=int, default=8)
    args = parser.parse_args()

    audio_root = Path(args.audio_root).resolve()
    output_root = Path(args.output_root).resolve()
    summary_path = (
        output_root.parent / "logs" / f"whisper_week{args.week:02d}_batch.jsonl"
    )
    summary_path.parent.mkdir(parents=True, exist_ok=True)

    audio_files = collect_audio_files(audio_root, args.week)
    if not audio_files:
        raise FileNotFoundError(
            f"No MP3 files found under {audio_root} for week {args.week}"
        )

    summary_records = []

    requested_device = args.device
    resolved_device = resolve_device(requested_device)
    model, _memory_mb = load_whisper_model(args.model, resolved_device)
    actual_device = resolved_device

    for audio_path in audio_files:
        output_path = output_root / audio_path.relative_to(audio_root)
        output_path = output_path.with_suffix(".json")
        if output_path.exists():
            print_progress(f"skip existing output={output_path}")
            continue

        try:
            print_progress(f"input={audio_path}")
            payload = transcribe_with_loaded_model(
                model,
                audio_path,
                model_name=args.model,
                language=args.language,
                requested_device=requested_device,
                actual_device=actual_device,
                batch_size=args.batch_size,
            )
        except Exception as error:
            if actual_device != "mps":
                raise
            print_progress(f"mps failed ({error}); reloading model on cpu")
            actual_device = "cpu"
            model, _memory_mb = load_whisper_model(args.model, actual_device)
            payload = transcribe_with_loaded_model(
                model,
                audio_path,
                model_name=args.model,
                language=args.language,
                requested_device=requested_device,
                actual_device=actual_device,
                batch_size=args.batch_size,
            )

        save_payload(output_path, payload)
        print_progress(f"saved output={output_path}")
        record = {
            "audio_path": str(audio_path),
            "output_path": str(output_path),
            "elapsed_sec": payload["metadata"]["elapsed_sec"],
            "actual_device": payload["metadata"]["actual_device"],
            "finished_at": datetime.now(timezone.utc).isoformat(),
        }
        with summary_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        summary_records.append(record)

    print(
        json.dumps(
            {
                "ok": True,
                "week": args.week,
                "file_count": len(audio_files),
                "saved_count": len(summary_records),
                "summary_path": str(summary_path),
            },
            ensure_ascii=False,
        )
    )

    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print_progress(f"error: {error}")
        raise
