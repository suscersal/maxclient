#!/usr/bin/env python3
"""Собирает русские таблицы Web K для страницы и воркера. Запуск из корня репозитория."""

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
TG = HERE.parents[1] / "static" / "tg"


def generate(source, page, worker):
    strings = json.loads((HERE / source).read_text(encoding="utf-8"))
    data = json.dumps(strings, ensure_ascii=False, separators=(",", ":"))
    # Страница и воркер используют один словарь под разными именами из сборки Web K.
    (TG / page).write_text(f"export default {data};\n", encoding="utf-8", newline="\n")
    (TG / worker).write_text(f'export {{ default }} from "./{page}";\n', encoding="utf-8", newline="\n")


if __name__ == "__main__":
    generate("ru.json", "lang-BkGQfk9e.js", "lang-BFLiMQV7.js")
    generate("ru-sign.json", "langSign-1K_7fqZs.js", "langSign--o3EMOL-.js")
