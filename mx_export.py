"""Экспорт истории из открытой сессии MAX в автономный ZIP."""

import html
import shutil
import tempfile
import time
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone

from flask import jsonify, request, send_file

from mx_storage import _cur_acct


def _request(client, opcode, payload):
    packet = client.send_wait(opcode, payload, timeout=20)
    if not packet or packet.get("cmd") != 256 or not isinstance(packet.get("payload"), dict):
        raise ConnectionError("MAX не вернул данные")
    return packet["payload"]


def _history(client, chat_id):
    cursor = int(time.time() * 1000) + 86400000
    messages = {}
    while True:
        page = _request(
            client, 49, {"chatId": chat_id, "from": cursor, "forward": 0, "backward": 50, "getMessages": True}
        ).get("messages", [])
        if not page:
            break
        for message in page:
            messages[str(message["id"])] = message
        oldest = min(int(m["time"]) for m in page)
        if oldest >= cursor:
            if len(page) >= 50:
                raise ValueError("Не удалось продолжить историю")
            break
        cursor = oldest
    return sorted(messages.values(), key=lambda message: int(message["time"]))


def _media_url(client, chat_id, message, attach):
    kind = attach.get("_type")
    if kind == "PHOTO":
        return attach.get("baseUrl") or attach.get("url")
    data = {"chatId": chat_id, "messageId": int(message["id"])}
    if kind == "VIDEO":
        data.update(videoId=int(attach["videoId"]), token=attach["token"])
        sources = _request(client, 83, data)
        return next(
            (sources[f"MP4_{q}"] for q in (1080, 720, 480, 360, 240, 144) if sources.get(f"MP4_{q}")), None
        )
    if kind == "FILE" and str(attach.get("name", "")).lower().endswith((".mp4", ".mov", ".webm")):
        data["fileId"] = int(attach["fileId"])
        return _request(client, 88, data).get("url")
    return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def _download(url, archive, name):
    parts = urllib.parse.urlsplit(url)
    host = parts.hostname or ""
    if parts.scheme != "https" or not any(
        host == h or host.endswith("." + h) for h in ("max.ru", "oneme.ru", "okcdn.ru", "selcdn.net")
    ):
        raise ValueError("Недопустимый адрес вложения")
    # Адрес может прийти из сообщения. Не переходим по редиректам на произвольные хосты.
    opener = urllib.request.build_opener(_NoRedirect())
    with opener.open(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=30) as resp:
        if resp.status != 200:
            raise OSError("Не удалось скачать вложение")
        with archive.open(name, "w", force_zip64=True) as target:
            shutil.copyfileobj(resp, target, 256 * 1024)


def write_archive(file, client, chat_id):
    messages = _history(client, chat_id)
    rows = [
        '<!doctype html><html lang="ru"><meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        "<title>Переписка MAX</title><style>body{font:16px system-ui;max-width:760px;margin:auto;padding:16px}"
        "article{border-top:1px solid #ccc;padding:12px 0;overflow-wrap:anywhere}p{white-space:pre-wrap}"
        "img,video{display:block;max-width:100%;max-height:70vh;margin:8px 0}</style>",
        f"<h1>Чат {chat_id}</h1><p>Сообщений — {len(messages)}. Время указано в UTC.</p>",
    ]
    missing = 0
    with zipfile.ZipFile(file, "w") as archive:
        for index, message in enumerate(messages):
            date = datetime.fromtimestamp(int(message["time"]) / 1000, timezone.utc)
            sender = html.escape(str(message.get("sender") or "Система"))
            rows.append(f"<article><b>{sender}</b> · {date:%d.%m.%Y %H:%M}")
            text = str(message.get("text") or "")
            if text.startswith(("⛨E2E:", "⛨M1:", "\u2063" * 4)):
                rows.append("<p>Защищённое сообщение доступно только в чате.</p></article>")
                continue
            rows.append(f"<p>{html.escape(text)}</p>")
            for number, attach in enumerate(message.get("attaches") or []):
                kind = attach.get("_type")
                if kind not in ("PHOTO", "VIDEO", "FILE"):
                    rows.append(f"<p>[{html.escape(str(kind))}]</p>")
                    continue
                try:
                    url = _media_url(client, chat_id, message, attach)
                    if not url:
                        raise ValueError("Нет ссылки")
                    ext = "jpg" if kind == "PHOTO" else "mp4"
                    if kind == "FILE":
                        ext = attach["name"].rsplit(".", 1)[-1].lower()
                    name = f"media/{index}-{number}.{ext}"
                    _download(url, archive, name)
                    rows.append(
                        f'<img src="{name}" alt="Фото">'
                        if kind == "PHOTO"
                        else f'<video controls preload="none" src="{name}"></video>'
                    )
                except (KeyError, ValueError, OSError, TypeError):
                    missing += 1
                    rows.append("<p>Вложение недоступно.</p>")
            rows.append("</article>")
        rows.append("</html>")
        archive.writestr("index.html", "\n".join(rows), compress_type=zipfile.ZIP_DEFLATED)
    return missing


def register_export(app, sessions):
    @app.post("/api/export-chat")
    def export_chat():
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or type(data.get("chatId")) is not int:
            return jsonify(error="Укажите чат"), 400
        client = sessions.get("client")
        if not client or client._acct != _cur_acct() or not client._connected:
            return jsonify(error="Откройте чат и дождитесь подключения"), 409
        file = tempfile.TemporaryFile()
        try:
            missing = write_archive(file, client, data["chatId"])
            file.seek(0)
            response = send_file(
                file,
                mimetype="application/zip",
                as_attachment=True,
                download_name="max-chat.zip",
                conditional=False,
            )
            response.headers["X-Missing-Attachments"] = str(missing)
            response.headers["Cache-Control"] = "no-store"
            return response
        except Exception:
            file.close()
            app.logger.exception("Не удалось экспортировать историю чата")
            return jsonify(error="Не удалось загрузить историю. Проверьте подключение и место на диске."), 502
