import base64
import hashlib
import json
import logging
import os
import secrets
import threading
import time

from flask import Blueprint, has_request_context, jsonify, request

logger = logging.getLogger(__name__)


SESSION_FILE = os.getenv("SESSION_FILE", os.path.join(os.path.dirname(__file__), "session.json"))
SESSION_KEY_FILE = os.path.join(os.path.dirname(SESSION_FILE), "session.key")


# --- Несколько аккаунтов MAX ---
# Аккаунт выбирается параметром ?acc=N (или ?account=N / заголовком X-Account), N = 1..4.
# Аккаунт 1 — как раньше (session.json, chats_cache.json, ...). Аккаунты 2..4 пишут в
# session.acc2.json, chats_cache.acc2.json и т.д. Для WebSocket /relay и его потока приёма
# номер хранится в thread-local, потому что у них нет request-контекста.
_acct_tls = threading.local()


def _cur_acct() -> int:
    n = getattr(_acct_tls, "n", None)
    if n is None:
        try:
            if has_request_context():
                n = int(
                    request.args.get("acc")
                    or request.args.get("account")
                    or request.headers.get("X-Account")
                    or 1
                )
        except Exception:
            n = 1
    return n if isinstance(n, int) and 1 <= n <= 4 else 1


def _acct_path(path: str) -> str:
    n = _cur_acct()
    if n == 1:
        return path
    root, ext = os.path.splitext(path)
    return f"{root}.acc{n}{ext}"


def _sess_path() -> str:
    return _acct_path(SESSION_FILE)


# Локальный кэш списка чатов — показываем его офлайн, если сервер недоступен
# и лимит попыток переподключения исчерпан.
CHATS_CACHE_FILE = os.getenv("CHATS_CACHE_FILE", os.path.join(os.path.dirname(__file__), "chats_cache.json"))
# Локальный кэш последних сообщений по каждому чату (для офлайн-режима —
# чтобы при открытии чата без сети показывались хотя бы последние сообщения,
# а не пустой список). Хранит не более MESSAGES_CACHE_LIMIT сообщений на чат.
MESSAGES_CACHE_FILE = os.getenv(
    "MESSAGES_CACHE_FILE", os.path.join(os.path.dirname(__file__), "messages_cache.json")
)
MESSAGES_CACHE_LIMIT = 20


# --- Шифрование session.json на диске ---
# Без сторонних пакетов (не хотим тащить cryptography в Android-сборку через
# Chaquopy — рискованно) — простой, но настоящий потоковый шифр на hashlib.
# Ключ лежит в отдельном файле session.key рядом с session.json; если кто-то
# получит доступ к папке приложения целиком, оба файла всё равно будут видны —
# это защита от случайного просмотра/утечки одного файла, не от root-доступа.
def _get_or_create_encryption_key() -> bytes:
    if os.path.exists(SESSION_KEY_FILE):
        with open(SESSION_KEY_FILE, "rb") as f:
            return f.read()
    key = secrets.token_bytes(32)
    with open(SESSION_KEY_FILE, "wb") as f:
        f.write(key)
    try:
        os.chmod(SESSION_KEY_FILE, 0o600)
    except Exception:
        pass
    return key


def _keystream(key: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        out += hashlib.sha256(key + counter.to_bytes(8, "big")).digest()
        counter += 1
    return bytes(out[:length])


def _xor_bytes(data: bytes, key: bytes) -> bytes:
    ks = _keystream(key, len(data))
    return bytes(a ^ b for a, b in zip(data, ks))


def _encrypt_session_dict(data: dict) -> str:
    key = _get_or_create_encryption_key()
    raw = json.dumps(data).encode("utf-8")
    cipher = _xor_bytes(raw, key)
    return base64.b64encode(cipher).decode("ascii")


def _decrypt_session_blob(blob: str) -> dict:
    key = _get_or_create_encryption_key()
    cipher = base64.b64decode(blob.encode("ascii"))
    raw = _xor_bytes(cipher, key)
    return json.loads(raw.decode("utf-8"))


# --- Работа с сессией ---
def load_session():
    if os.path.exists(_sess_path()):
        try:
            with open(_sess_path()) as f:
                content = f.read()
            # Поддержка старого формата (обычный plaintext JSON) для плавного
            # перехода — если файл ещё не зашифрован, читаем как есть и при
            # следующем save_session он уже сохранится зашифрованным.
            try:
                return json.loads(content)
            except json.JSONDecodeError:
                return _decrypt_session_blob(content)
        except Exception as e:
            logger.warning(f"[session] failed to load: {e}")
    return {}


def save_session(data: dict):
    encrypted = _encrypt_session_dict(data)
    with open(_sess_path(), "w") as f:
        f.write(encrypted)
    try:
        os.chmod(_sess_path(), 0o600)
    except Exception:
        pass


def load_chats_cache():
    """Читает последний сохранённый на диск список чатов (для офлайн-режима).
    Файл хранится зашифрованным тем же ключом, что и session.json (см.
    _encrypt_session_dict/_decrypt_session_blob) — старый формат (обычный
    plaintext JSON) тоже поддерживается для плавного перехода."""
    if os.path.exists(_acct_path(CHATS_CACHE_FILE)):
        try:
            with open(_acct_path(CHATS_CACHE_FILE), "r", encoding="utf-8") as f:
                content = f.read()
            try:
                return json.loads(content)
            except json.JSONDecodeError:
                return _decrypt_session_blob(content)
        except Exception as e:
            logger.warning(f"[chats-cache] failed to load: {e}")
    return None


def save_chats_cache(data: dict):
    """Сохраняет список чатов на диск (зашифрованным, как session.json),
    чтобы показать их офлайн при отсутствии сети."""
    try:
        encrypted = _encrypt_session_dict(data)
        tmp_path = _acct_path(CHATS_CACHE_FILE) + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            f.write(encrypted)
        os.replace(tmp_path, _acct_path(CHATS_CACHE_FILE))
        try:
            os.chmod(_acct_path(CHATS_CACHE_FILE), 0o600)
        except Exception:
            pass
    except Exception as e:
        logger.warning(f"[chats-cache] failed to save: {e}")


def _read_messages_cache() -> dict:
    """Читает кэш последних сообщений по чатам (зашифрован так же, как
    session.json). Формат: {"<chatId>": {"messages": [...], "savedAt": ms}}."""
    if os.path.exists(_acct_path(MESSAGES_CACHE_FILE)):
        try:
            with open(_acct_path(MESSAGES_CACHE_FILE), "r", encoding="utf-8") as f:
                content = f.read()
            try:
                return json.loads(content)
            except json.JSONDecodeError:
                return _decrypt_session_blob(content)
        except Exception as e:
            logger.warning(f"[messages-cache] failed to load: {e}")
    return {}


# Разобранный кеш в памяти (ключ — путь файла аккаунта): не читаем и не
# расшифровываем весь файл на каждое открытие чата.
_messages_mem = {}
_messages_lock = threading.RLock()


def load_messages_cache() -> dict:
    with _messages_lock:
        path = _acct_path(MESSAGES_CACHE_FILE)
        if path not in _messages_mem:
            _messages_mem[path] = _read_messages_cache()
        return dict(_messages_mem[path])


def save_messages_cache(data: dict):
    with _messages_lock:
        _messages_mem[_acct_path(MESSAGES_CACHE_FILE)] = dict(data)
        _write_messages_cache(data)


def _write_messages_cache(data: dict):
    """Сохраняет кэш последних сообщений по чатам на диск, зашифрованным
    тем же ключом, что и session.json."""
    try:
        encrypted = _encrypt_session_dict(data)
        tmp_path = _acct_path(MESSAGES_CACHE_FILE) + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            f.write(encrypted)
        os.replace(tmp_path, _acct_path(MESSAGES_CACHE_FILE))
        try:
            os.chmod(_acct_path(MESSAGES_CACHE_FILE), 0o600)
        except Exception:
            pass
    except Exception as e:
        logger.warning(f"[messages-cache] failed to save: {e}")


cache_api = Blueprint("cache", __name__)


@cache_api.route("/api/chats-cache", methods=["GET"])
def get_chats_cache():
    """Отдаёт последний сохранённый на диск список чатов для офлайн-режима."""
    cache = load_chats_cache()
    if cache is None:
        return jsonify({"success": False})
    return jsonify({"success": True, "data": cache})


@cache_api.route("/api/chats-cache", methods=["POST"])
def post_chats_cache():
    """Сохраняет присланный список чатов на диск (для показа офлайн)."""
    payload = request.get_json(force=True, silent=True) or {}
    save_chats_cache(payload)
    return jsonify({"success": True})


@cache_api.route("/api/messages-cache", methods=["GET"])
def get_messages_cache():
    """Отдаёт последние сохранённые сообщения одного чата (для офлайн-режима).
    Без ?chatId= отдаёт все чаты разом (предзагрузка при старте)."""
    chat_id = request.args.get("chatId", "")
    cache = load_messages_cache()
    if not chat_id:
        return jsonify({"success": True, "data": cache})
    entry = cache.get(chat_id)
    if entry is None:
        return jsonify({"success": False})
    return jsonify({"success": True, "data": entry})


@cache_api.route("/api/messages-cache", methods=["POST"])
def post_messages_cache():
    """Сохраняет последние сообщения одного чата на диск (не более
    MESSAGES_CACHE_LIMIT штук — самые свежие по полю time)."""
    payload = request.get_json(force=True, silent=True) or {}
    chat_id = str(payload.get("chatId", ""))
    messages = payload.get("messages")
    if not chat_id or not isinstance(messages, list):
        return jsonify({"success": False, "error": "chatId and messages required"}), 400

    trimmed = sorted(messages, key=lambda m: m.get("time", 0))[-MESSAGES_CACHE_LIMIT:]

    with _messages_lock:
        cache = load_messages_cache()
        cache[chat_id] = {"messages": trimmed, "savedAt": int(time.time() * 1000)}
        save_messages_cache(cache)
    return jsonify({"success": True})
