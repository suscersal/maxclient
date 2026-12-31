"""Прогресс передачи от локального bridge до сервера MAX."""

from functools import wraps
from threading import Event, Lock
from uuid import UUID

from flask import Blueprint, g, jsonify, request

from mx_storage import _cur_acct

uploads = Blueprint("uploads", __name__)
_active = {}
_lock = Lock()


class Transfer:
    def __init__(self):
        self.sent = 0
        self.total = 0
        self.cancelled = Event()

    def chunks(self, data):
        self.total = len(data)
        view = memoryview(data)
        for offset in range(0, self.total, 256 * 1024):
            if self.cancelled.is_set():
                raise InterruptedError("Загрузка отменена")
            chunk = view[offset : offset + 256 * 1024]
            yield chunk
            self.sent += len(chunk)


def track_upload(handler):
    @wraps(handler)
    def tracked():
        upload_id = request.headers.get("X-Upload-ID")
        if not upload_id:
            return handler()
        try:
            key = (_cur_acct(), UUID(upload_id))
        except ValueError:
            return jsonify(error="Некорректный номер загрузки"), 400
        with _lock:
            if key in _active:
                return jsonify(error="Загрузка уже начата"), 409
            g.transfer = _active[key] = Transfer()
        try:
            return handler()
        finally:
            with _lock:
                _active.pop(key, None)

    return tracked


def upload_body(data):
    transfer = g.get("transfer")
    return transfer.chunks(data) if transfer else data


@uploads.route("/api/uploads/<uuid:upload_id>", methods=["GET", "DELETE"])
def upload_status(upload_id):
    with _lock:
        transfer = _active.get((_cur_acct(), upload_id))
    if not transfer:
        return jsonify(active=False)
    if request.method == "DELETE":
        transfer.cancelled.set()
    return jsonify(active=True, sent=transfer.sent, total=transfer.total)
