#!/usr/bin/env python3
"""Скачивает оригинальный APK MAX (ru.oneme.app) и пишет sha256.

Источник: кнопка «APK (ГОСТ)» на https://download.max.ru/ - это трекинг-ссылка
trk.mail.ru, редирект уходит на сам APK. Переопределить: MAX_APK_URL.

Использование: fetch-max-apk.py [каталог]   (по умолчанию max-apk)
В CI дополнительно пишет apk_path/sha256 в $GITHUB_OUTPUT.
"""
import hashlib
import os
import sys
from pathlib import Path

import requests

UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) maxclient-apk-fetch"}
DEFAULT_URL = "https://trk.mail.ru/c/tmi7y5"


def find_apk_url() -> str:
    return os.environ.get("MAX_APK_URL", "").strip() or DEFAULT_URL


def main() -> None:
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "max-apk")
    out.mkdir(parents=True, exist_ok=True)
    apk = out / "max.apk"
    url = find_apk_url()
    print("APK:", url)
    h = hashlib.sha256()
    with requests.get(url, headers=UA, stream=True, timeout=60) as r:
        r.raise_for_status()
        print("после редиректов:", r.url, r.headers.get("content-type"))
        with open(apk, "wb") as f:
            for chunk in r.iter_content(1 << 20):
                f.write(chunk)
                h.update(chunk)
    if apk.stat().st_size < 1_000_000 or apk.read_bytes()[:2] != b"PK":
        sys.exit("Скачанный файл не похож на APK")
    digest = h.hexdigest()
    print("sha256:", digest)
    gh = os.environ.get("GITHUB_OUTPUT")
    if gh:
        with open(gh, "a") as f:
            f.write(f"apk_path={apk}\nsha256={digest}\n")


if __name__ == "__main__":
    main()
