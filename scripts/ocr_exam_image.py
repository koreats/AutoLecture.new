#!/usr/bin/env python3

import argparse
import json
from pathlib import Path

import pytesseract
from PIL import Image, ImageOps


def preprocess_image(image_path):
    image = Image.open(image_path).convert("L")
    width, height = image.size
    image = image.resize((max(width * 2, width), max(height * 2, height)))
    image = ImageOps.autocontrast(image)
    image = image.point(lambda value: 255 if value > 180 else 0)
    return image


def group_lines(data):
    grouped = {}
    total = len(data.get("text", []))
    for index in range(total):
        text = str(data["text"][index] or "").strip()
        if not text:
            continue
        confidence = (
            float(data["conf"][index])
            if data["conf"][index] not in {"-1", -1}
            else -1.0
        )
        if confidence >= 0 and confidence < 20:
            continue
        key = (
            int(data.get("block_num", [0])[index]),
            int(data.get("par_num", [0])[index]),
            int(data.get("line_num", [0])[index]),
        )
        grouped.setdefault(key, []).append(
            {
                "text": text,
                "left": int(data.get("left", [0])[index]),
                "top": int(data.get("top", [0])[index]),
                "width": int(data.get("width", [0])[index]),
                "height": int(data.get("height", [0])[index]),
                "conf": confidence,
            }
        )

    lines = []
    for _, words in sorted(
        grouped.items(),
        key=lambda entry: (
            min(item["top"] for item in entry[1]),
            min(item["left"] for item in entry[1]),
        ),
    ):
        words = sorted(words, key=lambda item: item["left"])
        text = " ".join(item["text"] for item in words).strip()
        if not text:
            continue
        lines.append(
            {
                "text": text,
                "left": min(item["left"] for item in words),
                "top": min(item["top"] for item in words),
                "width": max(item["left"] + item["width"] for item in words)
                - min(item["left"] for item in words),
                "height": max(item["height"] for item in words),
                "confidence": round(
                    sum(item["conf"] for item in words if item["conf"] >= 0)
                    / max(len([item for item in words if item["conf"] >= 0]), 1),
                    2,
                ),
            }
        )
    return lines


def ocr_image(image_path, lang, psm):
    processed = preprocess_image(image_path)
    config = f"--oem 3 --psm {psm}"
    data = pytesseract.image_to_data(
        processed, lang=lang, config=config, output_type=pytesseract.Output.DICT
    )
    lines = group_lines(data)
    return {
        "input_path": str(image_path),
        "line_count": len(lines),
        "lines": lines,
        "text": "\n".join(line["text"] for line in lines).strip(),
        "meta": {
            "lang": lang,
            "psm": psm,
            "width": processed.size[0],
            "height": processed.size[1],
        },
    }


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Run local OCR on exam images")
    parser.add_argument("images", nargs="+", help="Image files to OCR")
    parser.add_argument("--lang", default="kor+eng", help="Tesseract language set")
    parser.add_argument(
        "--psm", type=int, default=6, help="Tesseract page segmentation mode"
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    pages = []
    for page_no, image_arg in enumerate(args.images, start=1):
        image_path = Path(image_arg).resolve()
        if not image_path.exists():
            pages.append(
                {
                    "page_no": page_no,
                    "input_path": str(image_path),
                    "error": "Image file not found",
                    "lines": [],
                    "text": "",
                }
            )
            continue
        try:
            page = ocr_image(image_path, args.lang, args.psm)
            page["page_no"] = page_no
            pages.append(page)
        except Exception as error:
            pages.append(
                {
                    "page_no": page_no,
                    "input_path": str(image_path),
                    "error": str(error),
                    "lines": [],
                    "text": "",
                }
            )

    ok = any(page.get("text") for page in pages)
    print(
        json.dumps(
            {"ok": ok, "page_count": len(pages), "pages": pages}, ensure_ascii=False
        )
    )


if __name__ == "__main__":
    main()
