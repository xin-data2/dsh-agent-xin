#!/usr/bin/env python3
"""Extract text from one or more images using RapidOCR (CPU, onnxruntime)."""
import sys
import warnings

warnings.filterwarnings("ignore")

try:
    from rapidocr_onnxruntime import RapidOCR
except Exception as exc:  # pragma: no cover
    print(f"OCR unavailable: {exc}", file=sys.stderr)
    sys.exit(1)


def main() -> None:
    if len(sys.argv) < 2:
        print("usage: ocr_image.py <image> [image...]", file=sys.stderr)
        sys.exit(2)
    ocr = RapidOCR()
    for path in sys.argv[1:]:
        result, _ = ocr(path)
        seen = set()
        for item in result or []:
            try:
                text = str(item[1]).strip()
            except Exception:
                continue
            if not text or text in seen:
                continue
            seen.add(text)
            print(text)


if __name__ == "__main__":
    main()
