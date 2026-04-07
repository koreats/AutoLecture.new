#!/usr/bin/env python3

import argparse
import json
import os
import shutil
import subprocess
import sys
import traceback
import uuid
from pathlib import Path

import pdfplumber
import pytesseract
from hwpx import TextExtractor
from docx import Document
from pdf2image import convert_from_path
from pptx import Presentation


SCRIPT_PATH = Path(__file__).resolve()
PROJECT_ROOT = SCRIPT_PATH.parent.parent
TEMP_ROOT = PROJECT_ROOT / "data" / "temp" / "extract_text"
PASSTHROUGH_SUFFIXES = {".txt", ".md"}
SUPPORTED_SUFFIXES = {".hwp", ".hwpx", ".pdf", ".docx", ".pptx", *PASSTHROUGH_SUFFIXES}
PDF_MIN_TEXT_LENGTH = 80
PDF_MIN_PAGE_TEXT_RATIO = 0.5
PDF_MIN_AVG_PAGE_TEXT = 12
HWP2HWPX_PROJECT = PROJECT_ROOT / "tools" / "hwp2hwpx"
HWP2HWPX_CLASSPATH_FILE = HWP2HWPX_PROJECT / "target" / "classpath.txt"
HWP2HWPX_JAR = HWP2HWPX_PROJECT / "target" / "hwp2hwpx-1.0.0.jar"
HWP2HWPX_RUNNER = PROJECT_ROOT / "scripts" / "hwp2hwpx_cli.java"


def build_result(
    ok, input_path, file_type, extractor, text="", warnings=None, meta=None
):
    normalized_text = text or ""
    return {
        "ok": bool(ok),
        "input_path": str(input_path),
        "file_type": file_type,
        "extractor": extractor,
        "text": normalized_text,
        "char_count": len(normalized_text),
        "warnings": warnings or [],
        "meta": meta or {},
    }


def build_error_result(
    input_path, file_type, extractor, error, warnings=None, meta=None
):
    result = build_result(
        False,
        input_path=input_path,
        file_type=file_type,
        extractor=extractor,
        text="",
        warnings=warnings,
        meta=meta,
    )
    result["error"] = {
        "type": type(error).__name__,
        "message": str(error),
    }
    return result


def detect_file_type(input_path):
    suffix = input_path.suffix.lower()
    if suffix not in SUPPORTED_SUFFIXES:
        raise ValueError(
            f"Unsupported file type: {suffix or '(no extension)'}. Supported: {', '.join(sorted(SUPPORTED_SUFFIXES))}"
        )
    return suffix.lstrip(".")


def ensure_input_file(input_path):
    if not input_path.exists() or not input_path.is_file():
        raise FileNotFoundError(f"Input file was not found: {input_path}")


def ensure_temp_root():
    TEMP_ROOT.mkdir(parents=True, exist_ok=True)


def make_temp_dir():
    ensure_temp_root()
    temp_dir = TEMP_ROOT / uuid.uuid4().hex[:12]
    temp_dir.mkdir(parents=True, exist_ok=True)
    return temp_dir


def cleanup_temp_dir(temp_dir):
    if temp_dir and temp_dir.exists():
        shutil.rmtree(temp_dir, ignore_errors=True)


def resolve_hwp5txt_path():
    executable_name = "hwp5txt.exe" if sys.platform.startswith("win") else "hwp5txt"
    sibling = Path(sys.executable).parent / executable_name
    if sibling.exists():
        return [str(sibling)]
    discovered = shutil.which(executable_name)
    if discovered:
        return [discovered]
    return [sys.executable, "-m", "hwp5.hwp5txt"]


def extract_hwp_text(input_path):
    command = [*resolve_hwp5txt_path(), str(input_path)]
    completed = subprocess.run(command, capture_output=True, text=True, check=False)
    if completed.returncode != 0:
        stderr = (completed.stderr or completed.stdout or "").strip()
        raise RuntimeError(stderr or "pyhwp hwp5txt failed")
    return completed.stdout.strip(), {
        "command": command,
    }


def resolve_hwp2hwpx_classpath():
    if not HWP2HWPX_JAR.exists() or not HWP2HWPX_CLASSPATH_FILE.exists():
        raise RuntimeError(
            "hwp2hwpx converter is not built. Expected jar/classpath under tools/hwp2hwpx/target"
        )
    dependencies = HWP2HWPX_CLASSPATH_FILE.read_text(encoding="utf-8").strip()
    classpath_entries = [str(HWP2HWPX_JAR)]
    if dependencies:
        classpath_entries.extend(dependencies.split(":"))
    return ":".join(classpath_entries)


def resolve_java_path():
    candidates = []
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        candidates.append(str(Path(java_home) / "bin" / "java"))
    candidates.extend(
        [
            "/opt/homebrew/opt/openjdk/bin/java",
            shutil.which("java"),
        ]
    )
    for candidate in candidates:
        if candidate and Path(candidate).exists():
            return candidate
    raise RuntimeError("Java runtime not found for hwp2hwpx conversion")


def convert_hwp_to_hwpx(input_path, temp_dir):
    output_path = temp_dir / f"{input_path.stem}.hwpx"
    command = [
        resolve_java_path(),
        "--class-path",
        resolve_hwp2hwpx_classpath(),
        str(HWP2HWPX_RUNNER),
        str(input_path),
        str(output_path),
    ]
    completed = subprocess.run(command, capture_output=True, text=True, check=False)
    if completed.returncode != 0 or not output_path.exists():
        stderr = (completed.stderr or completed.stdout or "").strip()
        raise RuntimeError(stderr or "hwp2hwpx conversion failed")
    return output_path, {"command": command, "output_path": str(output_path)}


def extract_hwpx_text(input_path, include_tables=True, markdown=True):
    if markdown:
        lines = []
        with TextExtractor(str(input_path)) as ext:
            for section in ext.iter_sections():
                if lines:
                    lines.extend(["", "---", ""])
                for para in ext.iter_paragraphs(section, include_nested=True):
                    text = para.text(object_behavior="nested")
                    if text.strip():
                        if para.is_nested:
                            lines.append(f"  {text}")
                        else:
                            lines.append(text)
        text = "\n".join(lines).strip()
        return text, {
            "format": "markdown",
            "include_tables": True,
        }

    object_behavior = "nested" if include_tables else "skip"
    with TextExtractor(str(input_path)) as ext:
        text = ext.extract_text(
            include_nested=include_tables,
            object_behavior=object_behavior,
            skip_empty=True,
        )
    return text.strip(), {
        "format": "plain",
        "include_tables": include_tables,
    }


def extract_passthrough_text(input_path):
    return input_path.read_text(encoding="utf-8"), {}


def extract_docx_text(input_path):
    document = Document(str(input_path))
    chunks = []
    paragraph_count = 0
    table_count = 0

    for paragraph in document.paragraphs:
        text = paragraph.text.strip()
        if text:
            chunks.append(text)
            paragraph_count += 1

    for table in document.tables:
        table_count += 1
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells]
            row_text = " | ".join(cell for cell in cells if cell)
            if row_text:
                chunks.append(row_text)

    return "\n\n".join(chunks).strip(), {
        "paragraph_count": paragraph_count,
        "table_count": table_count,
    }


def extract_pptx_text(input_path):
    presentation = Presentation(str(input_path))
    chunks = []
    slide_count = 0

    for slide_index, slide in enumerate(presentation.slides, start=1):
        slide_parts = []
        for shape in slide.shapes:
            text_frame = getattr(shape, "text_frame", None)
            if getattr(shape, "has_text_frame", False) and text_frame:
                text = text_frame.text.strip()
                if text:
                    slide_parts.append(text)
            if getattr(shape, "has_table", False):
                table = getattr(shape, "table", None)
                if not table:
                    continue
                for row in table.rows:
                    cells = [cell.text.strip() for cell in row.cells]
                    row_text = " | ".join(cell for cell in cells if cell)
                    if row_text:
                        slide_parts.append(row_text)
        if slide_parts:
            slide_count += 1
            chunks.append(f"--- Slide {slide_index} ---\n" + "\n".join(slide_parts))

    return "\n\n".join(chunks).strip(), {
        "slide_count": len(presentation.slides),
        "slides_with_text": slide_count,
    }


def extract_pdf_text_layer(input_path):
    pages = []
    total_pages = 0
    pages_with_any_text = 0
    pages_with_text = 0

    with pdfplumber.open(str(input_path)) as pdf:
        total_pages = len(pdf.pages)
        for page in pdf.pages:
            text = (page.extract_text() or "").strip()
            pages.append(text)
            if text:
                pages_with_any_text += 1
            if len(text) >= PDF_MIN_TEXT_LENGTH:
                pages_with_text += 1

    combined_text = "\n\n".join(page for page in pages if page).strip()
    any_text_ratio = (pages_with_any_text / total_pages) if total_pages else 0.0
    ratio = (pages_with_text / total_pages) if total_pages else 0.0
    avg_page_text = (
        (len(combined_text) / pages_with_any_text) if pages_with_any_text else 0.0
    )
    needs_ocr = total_pages > 0 and (
        not combined_text
        or (
            ratio < PDF_MIN_PAGE_TEXT_RATIO
            and any_text_ratio < 1.0
            and len(combined_text) < PDF_MIN_TEXT_LENGTH
        )
        or (
            any_text_ratio > 0.0
            and avg_page_text < PDF_MIN_AVG_PAGE_TEXT
            and len(combined_text) < PDF_MIN_TEXT_LENGTH
        )
    )

    return combined_text, {
        "page_count": total_pages,
        "pages_with_any_text": pages_with_any_text,
        "pages_with_text": pages_with_text,
        "page_any_text_ratio": any_text_ratio,
        "page_text_ratio": ratio,
        "avg_page_text": avg_page_text,
        "needs_ocr": needs_ocr,
    }


def extract_pdf_text_with_ocr(input_path, temp_dir):
    images = convert_from_path(
        str(input_path),
        dpi=300,
        fmt="png",
        output_folder=str(temp_dir),
    )
    pages = []
    for image in images:
        page_text = pytesseract.image_to_string(image, lang="kor+eng").strip()
        if page_text:
            pages.append(page_text)
    return "\n\n".join(pages).strip(), {
        "ocr_page_count": len(images),
    }


def extract_pdf_text(input_path, allow_ocr):
    warnings = []
    temp_dir = None
    embedded_text, meta = extract_pdf_text_layer(input_path)
    extractor = "pdfplumber"

    if not meta["needs_ocr"]:
        return embedded_text, extractor, warnings, meta

    warnings.append("Embedded PDF text was empty or weak.")
    if not allow_ocr:
        warnings.append("OCR fallback disabled by CLI flag.")
        return embedded_text, extractor, warnings, meta

    temp_dir = make_temp_dir()
    meta["temp_dir"] = str(temp_dir)
    try:
        ocr_text, ocr_meta = extract_pdf_text_with_ocr(input_path, temp_dir)
        meta.update(ocr_meta)
        if ocr_text:
            extractor = "pdfplumber+ocr"
            warnings.append("OCR fallback was used.")
            return ocr_text, extractor, warnings, meta
        warnings.append("OCR fallback produced no text.")
        return embedded_text, extractor, warnings, meta
    finally:
        cleanup_temp_dir(temp_dir)


def extract_text(input_path, allow_ocr=True):
    ensure_input_file(input_path)
    file_type = detect_file_type(input_path)

    if file_type == "hwp":
        temp_dir = make_temp_dir()
        warnings = []
        try:
            hwpx_path, conversion_meta = convert_hwp_to_hwpx(input_path, temp_dir)
            text, hwpx_meta = extract_hwpx_text(
                hwpx_path, include_tables=True, markdown=True
            )
            return build_result(
                True,
                input_path,
                file_type,
                "hwp2hwpx+python-hwpx",
                text=text,
                warnings=warnings,
                meta={
                    "conversion": conversion_meta,
                    "hwpx_meta": hwpx_meta,
                    "temp_dir": str(temp_dir),
                },
            )
        except Exception as conversion_error:
            warnings.append(f"HWP->HWPX path failed: {conversion_error}")
            text, meta = extract_hwp_text(input_path)
            return build_result(
                True,
                input_path,
                file_type,
                "pyhwp-hwp5txt",
                text=text,
                warnings=warnings,
                meta=meta,
            )
        finally:
            cleanup_temp_dir(temp_dir)

    if file_type == "hwpx":
        text, meta = extract_hwpx_text(input_path, include_tables=True, markdown=True)
        return build_result(
            True,
            input_path,
            file_type,
            "python-hwpx",
            text=text,
            meta=meta,
        )

    if file_type == "pdf":
        text, extractor, warnings, meta = extract_pdf_text(
            input_path, allow_ocr=allow_ocr
        )
        return build_result(
            True,
            input_path,
            file_type,
            extractor,
            text=text,
            warnings=warnings,
            meta=meta,
        )

    if file_type == "docx":
        text, meta = extract_docx_text(input_path)
        return build_result(
            True, input_path, file_type, "python-docx", text=text, meta=meta
        )

    if file_type == "pptx":
        text, meta = extract_pptx_text(input_path)
        return build_result(
            True, input_path, file_type, "python-pptx", text=text, meta=meta
        )

    text, meta = extract_passthrough_text(input_path)
    return build_result(
        True, input_path, file_type, "passthrough", text=text, meta=meta
    )


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="Extract text from supported course documents"
    )
    parser.add_argument("input_path", help="Path to the source file")
    parser.add_argument(
        "--no-ocr", action="store_true", help="Disable OCR fallback for PDF files"
    )
    parser.add_argument(
        "--pretty", action="store_true", help="Pretty-print JSON output"
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv or sys.argv[1:])
    input_path = Path(args.input_path).expanduser().resolve()

    try:
        result = extract_text(input_path, allow_ocr=not args.no_ocr)
        result["meta"]["python_executable"] = sys.executable
        result["meta"]["temp_root"] = str(TEMP_ROOT)
        print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
        return 0
    except Exception as error:
        file_type = (
            input_path.suffix.lower().lstrip(".") if input_path.suffix else "unknown"
        )
        result = build_error_result(
            input_path=input_path,
            file_type=file_type,
            extractor="unknown",
            error=error,
            warnings=["Extraction failed."],
            meta={
                "python_executable": sys.executable,
                "temp_root": str(TEMP_ROOT),
                "traceback": traceback.format_exc(limit=5),
            },
        )
        print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
