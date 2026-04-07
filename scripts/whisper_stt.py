#!/usr/bin/env python3

import argparse
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import torch
import whisper


def print_progress(message: str) -> None:
    print(f"[whisper_stt] {message}", file=sys.stderr, flush=True)


def resolve_device(requested_device: str) -> str:
    normalized = (requested_device or "auto").strip().lower()
    if normalized == "auto":
        if torch.cuda.is_available():
            return "cuda"
        if torch.backends.mps.is_available():
            return "mps"
        return "cpu"

    if normalized == "mps" and not torch.backends.mps.is_available():
        raise RuntimeError("Requested device 'mps' is not available")
    if normalized == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("Requested device 'cuda' is not available")

    return normalized


def parse_audio_metadata(audio_path: Path) -> dict:
    match = re.search(r"(subj_\d+)/w(\d{2})/lec(\d+)\.mp3$", str(audio_path))
    if not match:
        return {
            "subject": None,
            "week": None,
            "lecture": None,
        }

    return {
        "subject": match.group(1),
        "week": int(match.group(2)),
        "lecture": int(match.group(3)),
    }


def probe_duration_seconds(audio_path: Path) -> float:
    result = subprocess.run(
        [
            "ffprobe",
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            str(audio_path),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(result.stdout or "{}")
    return float(payload.get("format", {}).get("duration", 0) or 0)


def get_process_memory_mb() -> float:
    result = subprocess.run(
        ["ps", "-o", "rss=", "-p", str(os.getpid())],
        capture_output=True,
        text=True,
        check=True,
    )
    rss_kb = int((result.stdout or "0").strip() or 0)
    return round(rss_kb / 1024, 1)


def build_output_payload(
    audio_path: Path,
    result: dict,
    *,
    model_name: str,
    requested_device: str,
    actual_device: str,
    batch_size: int,
    elapsed_sec: float,
    memory_mb: float,
) -> dict:
    metadata = parse_audio_metadata(audio_path)
    metadata.update(
        {
            "model": model_name,
            "language": result.get("language"),
            "requested_device": requested_device,
            "actual_device": actual_device,
            "batch_size": batch_size,
            "duration_sec": probe_duration_seconds(audio_path),
            "converted_at": datetime.now(timezone.utc).isoformat(),
            "elapsed_sec": round(elapsed_sec, 3),
            "memory_mb": memory_mb,
            "source_file": str(audio_path),
        }
    )

    segments = []
    for segment in result.get("segments", []):
        segments.append(
            {
                "start": round(float(segment.get("start", 0.0)), 3),
                "end": round(float(segment.get("end", 0.0)), 3),
                "text": str(segment.get("text", "")).strip(),
            }
        )

    return {
        "metadata": metadata,
        "segments": segments,
        "full_text": str(result.get("text", "")).strip(),
    }


def _unwrap_model(candidate):
    if isinstance(candidate, tuple):
        for item in candidate:
            if hasattr(item, "transcribe"):
                return item
    return candidate


def load_whisper_model(model_name: str, device: str):
    print_progress(f"loading model={model_name} device={device}")
    model = _unwrap_model(whisper.load_model(model_name, device=device))
    if not hasattr(model, "transcribe"):
        raise TypeError(f"Loaded whisper model is invalid: {type(model)!r}")
    memory_mb = get_process_memory_mb()
    print_progress(f"model loaded; process memory {memory_mb:.1f} MB")
    return model, memory_mb


def transcribe_with_loaded_model(
    model,
    audio_path: Path,
    *,
    model_name: str,
    language: str,
    requested_device: str,
    actual_device: str,
    batch_size: int,
) -> dict:
    started_at = time.perf_counter()
    fp16 = actual_device == "cuda"
    memory_mb = get_process_memory_mb()

    print_progress("starting transcription")
    result = model.transcribe(
        str(audio_path),
        language=language,
        fp16=fp16,
        verbose=False,
        condition_on_previous_text=True,
        compression_ratio_threshold=2.4,
        logprob_threshold=-1.0,
        no_speech_threshold=0.6,
        initial_prompt="다음은 한국사이버대학교 강의 내용입니다.",
    )

    elapsed_sec = time.perf_counter() - started_at
    print_progress(f"transcription finished in {elapsed_sec:.1f}s")
    return build_output_payload(
        audio_path,
        result,
        model_name=model_name,
        requested_device=requested_device,
        actual_device=actual_device,
        batch_size=batch_size,
        elapsed_sec=elapsed_sec,
        memory_mb=memory_mb,
    )


def save_payload(output_path: Path, payload: dict) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def transcribe_with_model(
    audio_path: Path, model_name: str, language: str, device: str
) -> tuple[dict, str, float]:
    model, memory_mb = load_whisper_model(model_name, device)
    model = _unwrap_model(model)
    if not hasattr(model, "transcribe"):
        raise TypeError(f"Loaded whisper model is invalid in transcribe_with_model: {type(model)!r}")
    result = model.transcribe(
        str(audio_path),
        language=language,
        fp16=device == "cuda",
        verbose=False,
        condition_on_previous_text=True,
        compression_ratio_threshold=2.4,
        logprob_threshold=-1.0,
        no_speech_threshold=0.6,
        initial_prompt="다음은 한국사이버대학교 강의 내용입니다.",
    )
    return result, device, memory_mb


def transcribe_audio(
    audio_path: Path,
    model_name: str,
    language: str,
    requested_device: str,
    batch_size: int,
) -> dict:
    resolved_device = resolve_device(requested_device)
    started_at = time.perf_counter()
    memory_mb = 0.0

    try:
        result, actual_device, memory_mb = transcribe_with_model(
            audio_path, model_name, language, resolved_device
        )
    except Exception as error:
        if resolved_device != "mps":
            raise
        print_progress(f"mps failed ({error}); retrying on cpu")
        result, actual_device, memory_mb = transcribe_with_model(
            audio_path, model_name, language, "cpu"
        )

    elapsed_sec = time.perf_counter() - started_at
    print_progress(f"transcription finished in {elapsed_sec:.1f}s")
    return build_output_payload(
        audio_path,
        result,
        model_name=model_name,
        requested_device=requested_device,
        actual_device=actual_device,
        batch_size=batch_size,
        elapsed_sec=elapsed_sec,
        memory_mb=memory_mb,
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Transcribe one MP3 file with openai-whisper"
    )
    parser.add_argument("--input", required=True, help="Input MP3 path")
    parser.add_argument("--output", required=True, help="Output JSON path")
    parser.add_argument("--model", default="large-v3", help="Whisper model name")
    parser.add_argument("--language", default="ko", help="Input language")
    parser.add_argument(
        "--device", default="mps", help="Whisper device: mps, cpu, cuda, auto"
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=8,
        help="Reserved batch-size hint for orchestration metadata",
    )
    args = parser.parse_args()

    input_path = Path(args.input).expanduser().resolve()
    output_path = Path(args.output).expanduser().resolve()

    if not input_path.exists():
        raise FileNotFoundError(f"Input file does not exist: {input_path}")

    print_progress(f"input={input_path}")
    payload = transcribe_audio(
        input_path,
        model_name=args.model,
        language=args.language,
        requested_device=args.device,
        batch_size=args.batch_size,
    )

    save_payload(output_path, payload)
    print_progress(f"saved output={output_path}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print_progress(f"error: {error}")
        raise
