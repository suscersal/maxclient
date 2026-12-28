import collections
import json
import logging
import os
import queue
import random
import re
import secrets
import socket
import ssl
import struct
import sys
import threading
import time
import traceback
import uuid
import gzip
import html
import zipfile
import shutil
import msgpack
import concurrent.futures
from flask import Flask, send_from_directory, request, jsonify, Response, stream_with_context, redirect, has_request_context
from flask_sock import Sock
import lz4.block
import urllib.request
import urllib.error
import urllib.parse
import base64
import hashlib
import csv
import io

logging.basicConfig(level=logging.DEBUG)
logger = logging.getLogger(__name__)

# В APK нет терминала — питоновские логи раньше были видны только тут,
# в консоли (которой в APK не существует). Дублируем последние записи в
# память, чтобы отдать их по HTTP и показать в той же JS-панели "Лог"
# (см. /api/debug/pylog ниже и index.html, Настройки → Дебаг-дамп).
_PY_LOG_BUFFER = collections.deque(maxlen=500)
_PY_LOG_LOCK = threading.Lock()


class _RingBufferLogHandler(logging.Handler):
    def emit(self, record):
        try:
            line = self.format(record)
        except Exception:
            line = record.getMessage()
        with _PY_LOG_LOCK:
            _PY_LOG_BUFFER.append(line)


_ring_handler = _RingBufferLogHandler()
_ring_handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S"))
logging.getLogger().addHandler(_ring_handler)


# --- Глобальная защита от падения приложения на необработанных ошибках ---
#
# Раньше любое неотловленное исключение (в основном потоке, в фоновом
# threading.Thread или в обработчике /relay-вебсокета) могло улететь наверх
# через Chaquopy и уронить весь Android-процесс (см. PyException в логах).
# Ниже — три независимых предохранителя, которые просто печатают ошибку в
# консоль/logcat и продолжают работу вместо падения:
#
#   1. sys.excepthook       — необработанные исключения в главном потоке.
#   2. threading.excepthook — необработанные исключения в любом потоке,
#                             запущенном через threading.Thread (по умолчанию
#                             Python 3.8+ и так не роняет процесс из-за них,
#                             но молча проглатывает — здесь логируем явно).
#   3. safe_thread()        — обёртка для контролируемого запуска фоновых
#                             задач; используется вместо голого
#                             threading.Thread(target=...).start() там, где
#                             логично отделить один сбойный фон-таск от
#                             остальных при пересборке.
def _log_uncaught_exception(exc_type, exc_value, exc_tb, thread_name="MainThread"):
    try:
        formatted = "".join(traceback.format_exception(
            exc_type, exc_value, exc_tb))
    except Exception:
        formatted = f"{exc_type}: {exc_value}"
    # И через logger (попадёт в стандартный логгинг/logcat), и через print
    # (на случай, если logger почему-то не сконфигурирован на этом потоке) —
    # чтобы ошибка гарантированно осталась видна в консоли, а не потерялась.
    logger.error(f"[UNCAUGHT] Необработанное исключение в потоке "
                 f"'{thread_name}':\n{formatted}")
    print(f"[UNCAUGHT] Необработанное исключение в потоке "
          f"'{thread_name}':\n{formatted}", file=sys.stderr)


def _sys_excepthook(exc_type, exc_value, exc_tb):
    _log_uncaught_exception(exc_type, exc_value, exc_tb, "MainThread")


def _threading_excepthook(args):
    _log_uncaught_exception(
        args.exc_type, args.exc_value, args.exc_traceback,
        getattr(args.thread, "name", "?"))


sys.excepthook = _sys_excepthook
if hasattr(threading, "excepthook"):
    threading.excepthook = _threading_excepthook


def safe_thread(target, args=(), kwargs=None, name=None, daemon=True):
    """Запускает target в отдельном потоке так, чтобы исключение внутри

    него не улетело дальше как необработанное — оно ловится, логируется в
    консоль и поток просто завершается, вместо возможного падения всего
    процесса. Возвращает сам объект Thread (уже запущенный).
    """
    kwargs = kwargs or {}

    def _wrapped():
        try:
            target(*args, **kwargs)
        except Exception:
            logger.error(
                f"[safe_thread] Ошибка в фоновом потоке "
                f"'{name or getattr(target, '__name__', target)}':\n"
                f"{traceback.format_exc()}")

    t = threading.Thread(target=_wrapped, name=name, daemon=daemon)
    t.start()
    return t


# --- Конфигурация ---
HOST = os.getenv("MAX_HOST", "api.oneme.ru")
PORT = int(os.getenv("MAX_PORT", "443"))
SESSION_FILE = os.getenv("SESSION_FILE", os.path.join(
    os.path.dirname(__file__), "session.json"))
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
                n = int(request.args.get("acc") or request.args.get("account")
                        or request.headers.get("X-Account") or 1)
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
CHATS_CACHE_FILE = os.getenv("CHATS_CACHE_FILE", os.path.join(
    os.path.dirname(__file__), "chats_cache.json"))
# Локальный кэш последних сообщений по каждому чату (для офлайн-режима —
# чтобы при открытии чата без сети показывались хотя бы последние сообщения,
# а не пустой список). Хранит не более MESSAGES_CACHE_LIMIT сообщений на чат.
MESSAGES_CACHE_FILE = os.getenv("MESSAGES_CACHE_FILE", os.path.join(
    os.path.dirname(__file__), "messages_cache.json"))
MESSAGES_CACHE_LIMIT = 20
# lottie-web (анимации стикеров/лоадера) — не бандлим в сборку, а качаем один
# раз при первом (заведомо онлайн) запуске и кэшируем рядом с session.json.
# Дальше раздаём с диска (см. ensure_lottie_cached() и роут /lottie.min.js
# ниже) — интернет для этого больше не нужен.
LOTTIE_CACHE_FILE = os.getenv("LOTTIE_CACHE_FILE", os.path.join(
    os.path.dirname(SESSION_FILE), "lottie.min.js"))
LOTTIE_DOWNLOAD_URL = "https://raw.githubusercontent.com/airbnb/lottie-web/master/build/player/lottie.min.js"
# Полный каталог устройств, сертифицированных Google Play (Retail Branding /
# Marketing Name / Device / Model) — официальный публичный список Google,
# обновляется у них регулярно. Качаем один раз и кэшируем на диск (как
# lottie.min.js выше), чтобы список профилей устройств не был захардкожен и
# не требовал обновления бриджа вручную при выходе новых телефонов.
DEVICE_CATALOG_URL = "https://storage.googleapis.com/play_public/supported_devices.csv"
# Запасной вариант на случай, если .csv когда-нибудь станет недоступен —
# та же самая таблица, но отдаётся как HTML-страница (с той же датой
# обновления). Пробуем эту ссылку только если CSV не скачался.
DEVICE_CATALOG_HTML_FALLBACK_URL = "https://storage.googleapis.com/play_public/supported_devices.html"
DEVICE_CATALOG_FILE = os.getenv("DEVICE_CATALOG_FILE", os.path.join(
    os.path.dirname(SESSION_FILE), "device_catalog.json"))
DEVICE_CATALOG_REFRESH_HOURS = 24 * 7  # раз в неделю доскачиваем свежую версию
VERSION_CACHE_HOURS = 24

def _build_otp_payload(phone: str, auth_type: str) -> dict:
    p = {"phone": phone, "type": auth_type, "language": "ru"}
    try:
        sess = load_session()
        cs = sess.get("callsSeed"); did = sess.get("deviceId") or ""
        if cs is not None and did:
            p["mode"] = _compute_auth_mode(int(cs), did)
    except Exception as e:
        pass
    return p

# ВАЖНО: это НЕ "последняя версия MAX", а версия/сборка, ЖЁСТКО ПРИВЯЗАННАЯ
# к дайджестам SIG/DEX/SO ниже (_compute_auth_mode). Сервер сверяет
# fingerprint ('mode'/'chatCacheFingerprint') с тем, что должна давать
# РЕАЛЬНАЯ подпись/dex/so конкретной APK-сборки, заявленной в userAgent.appVersion
# хендшейка. Раньше здесь бралась "последняя версия" (скрейпилась с
# uptodown), которая со временем уходит вперёд и перестаёт соответствовать
# зашитым дайджестам — сервер формально принимает START_AUTH (200/токен), но
# СМС с кодом не присылает, т.к. клиент детектируется как поддельный/с
# рассинхронизированным fingerprint. Komet сам это учитывает и держит
# appVersion/buildNumber зашитыми (см. SpoofingService.hardcodedAppVersion =
# '26.23.2', hardcodedBuildNumber = 6779 в lib/core/storage/spoofing_service.dart) —
# именно этой паре и соответствуют дайджесты ниже, а не более новой 26.29.1,
# как ошибочно было подписано в комментарии раньше.
FALLBACK_APP_VERSION = "26.23.2"


def _compute_auth_mode(calls_seed: int, device_id: str) -> bytes:
    """ChatCacheFingerprint.compute из Komet (lib/core/protocol/chat_cache_fingerprint.dart).
    Хэши соответствуют пиновой сборке 26.23.2 (build 6779) - см.
    SpoofingService.hardcodedAppVersion/hardcodedBuildNumber в Komet.
    Поле 'mode' добавляется в OTP-запрос (opcode 17).

    ВАЖНО: обязательно возвращать bytes, а не list! Пакет собирается через
    msgpack.packb(payload, use_bin_type=True) (см. MaxClient.pack) — с этим
    флагом python bytes сериализуется как msgpack bin (то, что сервер
    ожидает под 'byte array'), а list сериализуется как msgpack array
    (последовательность отдельных integer-элементов) — совсем другой
    wire-формат. Раньше здесь стоял list(...), из-за чего сервер отвечал
    на START_AUTH ошибкой валидации протокола ('Expected byte array at
    54') и код вообще не уходил дальше этой проверки."""
    import hashlib, struct as _struct
    # Дайджесты из chat_cache_fingerprint.dart (Komet, сборка 26.23.2/6779)
    SIG = bytes.fromhex('1684414033eb263e2c615f8b7df5ed8793850a07656304997fbf07e9e21e1e93')
    DEX = bytes.fromhex('38cff46f392dc1734c308be011c2f0d8da152a390b41063dbb2c913e3032f4b3')
    SO  = bytes.fromhex('634ecc42b246784d975f180b4fecf903df235cdf0476da47163a85630eb1a6a8')
    # seed: int64 big-endian (как в _int64BigEndian в Dart)
    seed = _struct.pack('>q', calls_seed)
    dev  = device_id.encode('utf-8')
    sha  = lambda a, b, c: hashlib.sha256(a + b + c).digest()
    # порядок: SIG, DEX, SO (как в compute()) — конкатенация bytes, НЕ list
    return sha(SIG, seed, dev) + sha(DEX, seed, dev) + sha(SO, seed, dev)

# --- Локальная проверка сообщений на скам (опционально, выключено по умолчанию) ---
# Использует ЛЮБОЙ локальный сервер инференса с OpenAI-совместимым
# /v1/chat/completions (Ollama — localhost:11434, llama.cpp server —
# localhost:8080/8081, LM Studio — localhost:1234, и т.п.). Пользователь сам
# поднимает сервер и сам скачивает модель (например, с HuggingFace или из
# репозитория на GitHub) — бридж лишь стучится на указанный адрес и никуда
# больше сообщения не отправляет.
SCAM_CHECK_DEFAULT_URL = "http://localhost:11434/v1/chat/completions"
SCAM_CHECK_DEFAULT_MODEL = "llama3.1"
SCAM_CHECK_TIMEOUT = int(os.getenv("SCAM_CHECK_TIMEOUT", "20"))
# Таймаут на нативный on-device инференс (MediaPipe generateResponse). Это
# отдельный, обычно бОльший бюджет, т.к. локальная LLM на телефоне — особенно
# при первом прогреве/на слабом железе — может думать намного дольше, чем
# HTTP-запрос к внешнему серверу. Без этого таймаута зависший нативный вызов
# вешал весь скан навечно (checked не растёт, running остаётся true).
SCAM_CHECK_ONDEVICE_TIMEOUT = int(
    os.getenv("SCAM_CHECK_ONDEVICE_TIMEOUT", "45"))
# Промпт
SCAM_CHECK_SYSTEM_PROMPT = """
Ты — детектор скама. На вход одно сообщение. Верни только JSON:
{"is_scam": true|false, "confidence": 0-100, "reason": "до 5 слов по-русски"}.
confidence — целое 0..100 без % и без минуса.
reason — короткая причина.
Никакого текста кроме JSON.
"""
ASR_MODEL_CACHE_FILE = os.path.join(os.path.dirname(
    SESSION_FILE), "vosk-model-ru-small.zip")  # или .zip
ASR_MODEL_EXTRACTED_DIR = os.path.join(
    os.path.dirname(SESSION_FILE), "vosk-model-ru-small")
ASR_DOWNLOAD_URL = "https://alphacephei.com/vosk/models/vosk-model-small-ru-0.22.zip"  # ~40 МБ

# --- Whisper (whisper.cpp, собственная JNI-сборка — см.
# android/app/src/main/cpp) — альтернатива Vosk, точнее, но тяжелее.
# Дефолт — квантованная small-q5_1 (190 МБ): в отличие от прежней
# gated-AAR (dev.ffmpegkit-maintained), собственная сборка не имеет
# ограничений на квантование, так что нет смысла тянуть полные 466 МБ
# ggml-small.bin ради того же результата. Как и раньше, файл просто .bin —
# распаковывать не нужно. Кто хочет точность повыше — импортирует свою
# модель (см. /api/transcribe/model/import), вплоть до large-v3-turbo.
WHISPER_MODEL_FILE = os.path.join(
    os.path.dirname(SESSION_FILE), "ggml-small-q5_1.bin")
WHISPER_DOWNLOAD_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin"

_whisper_model_state = {
    "downloading": False,
    "ready": False,
    "error": None,
    "downloadedBytes": 0,
    "totalBytes": 0,
    "debugHeaderHex": None,   # hex первых байт скачанного файла — для диагностики
                              # без доступа к серверным логам (видно в debug-консоли UI)
}
_whisper_model_lock = threading.Lock()

# Пошаговый прогресс ОДНОГО текущего запроса на распознавание — чтобы
# видеть с фронта, на каком именно шаге всё стоит, ПОКА запрос ещё висит
# (а не только постфактум через diag при ошибке/таймауте, которые при
# настоящем зависании вообще не наступают). Каждый шаг пишем через
# _set_transcribe_progress(...) — простая структура на одного клиента
# (второй параллельный запрос перезапишет), этого достаточно для ручной
# диагностики, отдельная очередь под конкурентные запросы не нужна.
_transcribe_progress = {
    "stage": None,       # "download" | "decode" | "model_load" | "inference" | "done" | "error"
    "startedAt": None,
    "updatedAt": None,
    "detail": None,
}
_transcribe_progress_lock = threading.Lock()


def _set_transcribe_progress(stage: str, detail: str = None):
    now = time.time()
    with _transcribe_progress_lock:
        if stage == "download" or _transcribe_progress.get("startedAt") is None:
            _transcribe_progress["startedAt"] = now
        _transcribe_progress["stage"] = stage
        _transcribe_progress["detail"] = detail
        _transcribe_progress["updatedAt"] = now
    logger.debug(f"[transcribe][progress] {stage}: {detail}")


_asr_model_state = {
    "downloading": False,
    "ready": False,
    "error": None,
    "downloadedBytes": 0,
    "totalBytes": 0,
}
_asr_recognizer = None
_asr_lock = threading.Lock()


def _get_scam_check_settings():
    sess = load_session()
    cfg = sess.get("scamCheck", {})
    model_id = cfg.get("onDeviceModelId") or DEFAULT_ONDEVICE_MODEL_ID
    if model_id not in _ondevice_models():
        model_id = DEFAULT_ONDEVICE_MODEL_ID
    return {
        "enabled": bool(cfg.get("enabled", False)),
        "url": cfg.get("url") or SCAM_CHECK_DEFAULT_URL,
        "model": cfg.get("model") or SCAM_CHECK_DEFAULT_MODEL,
        # Модели Gemma на HuggingFace — gated: чтобы их скачать, недостаточно
        # прямой ссылки, нужен персональный токен пользователя, который
        # принял лицензию на странице модели (иначе сервер отвечает 401).
        # См. https://huggingface.co/litert-community/Gemma3-1B-IT — кнопка
        # "Acknowledge license", затем токен в Settings -> Access Tokens.
        "hfToken": cfg.get("hfToken", ""),
        # Какая on-device модель выбрана (см. ONDEVICE_MODELS ниже) — файл и
        # ссылка на скачивание берутся из каталога по этому id.
        "onDeviceModelId": model_id,
    }


def _save_scam_check_settings(patch: dict):
    sess = load_session()
    cfg = sess.get("scamCheck", {})
    cfg.update({k: v for k, v in patch.items() if v is not None})
    sess["scamCheck"] = cfg
    save_session(sess)
    return cfg


# --- Локальная расшифровка голосовых сообщений (отдельная нейронка) ---
#
# Отдельное от антискама меню: пользователь сам поднимает локальный
# Whisper-совместимый сервер (whisper.cpp server, whisper-asr-webservice,
# faster-whisper-server и т.п. с OpenAI-совместимым эндпоинтом
# /v1/audio/transcriptions) и указывает его адрес в настройках. Бридж
# скачивает аудио голосового сообщения (тот же URL, что и в /video-проксе),
# отправляет байты на этот сервер и кэширует результат по id сообщения,
# чтобы не гонять транскрибацию повторно при повторном открытии чата.
#
# Для слабых телефонов рекомендуется модель tiny/base (whisper.cpp: файлы
# ggml-tiny(-q5_1).bin / ggml-base(-q5_1).bin — на порядок легче тех же
# LLM-моделей антискама).
TRANSCRIBE_DEFAULT_URL = os.getenv(
    "TRANSCRIBE_DEFAULT_URL", "http://localhost:8090/v1/audio/transcriptions")
TRANSCRIBE_DEFAULT_MODEL = os.getenv(
    "TRANSCRIBE_DEFAULT_MODEL", "whisper-tiny")
TRANSCRIBE_DEFAULT_LANGUAGE = os.getenv("TRANSCRIBE_DEFAULT_LANGUAGE", "ru")
TRANSCRIBE_TIMEOUT = int(os.getenv("TRANSCRIBE_TIMEOUT", "60"))

# --- Внешний провайдер "custom" vs "yandex" vs "groq" ---
# "custom" — как и раньше, любой OpenAI-совместимый сервер по TRANSCRIBE_DEFAULT_URL.
# "yandex" — Yandex SpeechKit (облако Яндекса, не сервер пользователя). В этом
# режиме аудио отправляется на api.cloud.yandex.net, т.е. третьей стороне —
# сами байты голосового сообщения и его текст после расшифровки становятся
# доступны оператору (Яндексу) согласно его политике/условиям обработки данных.
# "groq" — Groq API (облако Groq, США), Whisper large-v3-turbo на их железе.
# Быстрее и точнее любого on-device варианта на слабом телефоне, бесплатный
# тариф достаточно щедрый для голосовых сообщений в мессенджере. Как и с
# Yandex — аудио уходит третьей стороне (Groq), это тоже стоит явно
# показать в UI, а не прятать.
TRANSCRIBE_PROVIDERS = ("custom", "yandex", "groq")
TRANSCRIBE_DEFAULT_PROVIDER = os.getenv(
    "TRANSCRIBE_DEFAULT_PROVIDER", "custom")
TRANSCRIBE_YANDEX_API_KEY = os.getenv("TRANSCRIBE_YANDEX_API_KEY", "")
TRANSCRIBE_YANDEX_FOLDER_ID = os.getenv("TRANSCRIBE_YANDEX_FOLDER_ID", "")
TRANSCRIBE_YANDEX_URL = os.getenv(
    "TRANSCRIBE_YANDEX_URL", "https://stt.api.cloud.yandex.net/speech/v1/stt:recognize")
# Yandex SpeechKit хочет lang в виде "ru-RU", а не просто "ru" — маппинг для
# самых частых случаев, остальное прокидываем как есть.
TRANSCRIBE_YANDEX_LANG_MAP = {"ru": "ru-RU", "en": "en-US"}

TRANSCRIBE_GROQ_API_KEY = os.getenv("TRANSCRIBE_GROQ_API_KEY", "")
TRANSCRIBE_GROQ_URL = os.getenv(
    "TRANSCRIBE_GROQ_URL", "https://api.groq.com/openai/v1/audio/transcriptions")
TRANSCRIBE_GROQ_MODEL = os.getenv(
    "TRANSCRIBE_GROQ_MODEL", "whisper-large-v3-turbo")
# Таймаут для on-device распознавания (Vosk/Whisper через JNI) — отдельный
# от TRANSCRIBE_TIMEOUT выше (тот — для внешнего сервера по сети). На
# слабых устройствах Whisper-инференс может идти долго даже в норме,
# поэтому лимит заметно больше, но конечен — чтобы запрос не висел вечно.
TRANSCRIBE_ONDEVICE_TIMEOUT = int(
    os.getenv("TRANSCRIBE_ONDEVICE_TIMEOUT", "100"))
TRANSCRIBE_CACHE_FILE = os.getenv("TRANSCRIBE_CACHE_FILE", os.path.join(
    os.path.dirname(SESSION_FILE), "transcribe_cache.json"))
TRANSCRIBE_CACHE_LIMIT = 500  # сколько расшифровок хранить (по всем чатам)

_transcribe_cache_lock = threading.Lock()


TRANSCRIBE_ONDEVICE_ENGINES = ("vosk", "whisper")
# ~40 МБ и быстрее — разумный дефолт;
TRANSCRIBE_DEFAULT_ONDEVICE_ENGINE = "vosk"
# whisper (466 МБ, точнее) — осознанный выбор пользователя в настройках.


def _get_transcribe_settings():
    sess = load_session()
    cfg = sess.get("transcribe", {})
    engine = cfg.get("onDeviceEngine") or TRANSCRIBE_DEFAULT_ONDEVICE_ENGINE
    if engine not in TRANSCRIBE_ONDEVICE_ENGINES:
        engine = TRANSCRIBE_DEFAULT_ONDEVICE_ENGINE
    provider = cfg.get("provider") or TRANSCRIBE_DEFAULT_PROVIDER
    if provider not in TRANSCRIBE_PROVIDERS:
        provider = TRANSCRIBE_DEFAULT_PROVIDER
    return {
        "enabled": bool(cfg.get("enabled", False)),
        # ВАЖНО: раньше здесь стоял "or TRANSCRIBE_DEFAULT_URL", из-за чего
        # url всегда был "заполнен" (localhost:8090), даже если пользователь
        # ничего не настраивал — и код, и поле в UI считали внешний провайдер
        # настроенным, а на деле там никто не слушает (WinError 10061 /
        # Connection refused). Теперь url пустой, пока пользователь сам его
        # не впишет — TRANSCRIBE_DEFAULT_URL остаётся только подсказкой
        # (placeholder) в UI, а не реальным значением.
        "url": cfg.get("url") or "",
        "model": cfg.get("model") or TRANSCRIBE_DEFAULT_MODEL,
        "language": cfg.get("language") or TRANSCRIBE_DEFAULT_LANGUAGE,
        # Какой on-device движок использовать — "vosk" (лёгкий, ~40 МБ) или
        # "whisper" (точнее, 466 МБ). Внешний Whisper-сервер (url/model выше)
        # — отдельный fallback-путь, не зависит от этого выбора.
        "onDeviceEngine": engine,
        # "custom" — свой/сторонний OpenAI-совместимый сервер по url выше;
        # "yandex" — Yandex SpeechKit (облако Яндекса). При "yandex" аудио и
        # текст расшифровки уходят на серверы Яндекса, а не остаются локально.
        "provider": provider,
        "yandexApiKey": cfg.get("yandexApiKey") or TRANSCRIBE_YANDEX_API_KEY,
        "yandexFolderId": cfg.get("yandexFolderId") or TRANSCRIBE_YANDEX_FOLDER_ID,
        "groqApiKey": cfg.get("groqApiKey") or TRANSCRIBE_GROQ_API_KEY,
    }


def _save_transcribe_settings(patch: dict):
    sess = load_session()
    cfg = sess.get("transcribe", {})
    cfg.update({k: v for k, v in patch.items() if v is not None})
    sess["transcribe"] = cfg
    save_session(sess)
    return cfg


# --- On-device распознавание (Android): Vosk через Chaquopy ---
#
# В отличие от антискама (LLM, сотни МБ, требует GPU/NPU) распознавание речи
# должно тянуть даже слабый телефон — поэтому тут не MediaPipe-LLM и не
# внешний сервер, а Vosk: маленькая офлайн-модель (~40 МБ для ru-small),
# работает на CPU в реальном времени даже на старых устройствах.
# com.alphacephei:vosk-android уже подключена в build.gradle — Java-классы
# внутри неё лежат в пакете org.vosk (НЕ com.alphacephei.vosk — это только
# maven-координаты, groupId у них исторически не совпадает с пакетом).
#
# Vosk принимает только сырой PCM16 mono. Голосовые сообщения приходят в
# OGG/Opus — решаем это средствами самого Android (android.media.
# MediaExtractor + MediaCodec), без ffmpeg и без сторонних C-библиотек,
# которые Chaquopy не соберёт под arm64 сама.
_asr_model_lock = threading.Lock()
_vosk_model = None  # кешируем — инициализация модели не бесплатная


def _ensure_asr_download_dir():
    os.makedirs(os.path.dirname(ASR_MODEL_CACHE_FILE), exist_ok=True)


def _install_vosk_model_from_zip(zip_path: str) -> bool:
    """Общая часть между скачиванием (ensure_asr_model_cached) и ручным
    импортом (import_ondevice_model): проверяет, что файл — валидный zip, и
    распаковывает его в ASR_MODEL_EXTRACTED_DIR атомарно (через .part).
    Возвращает False (и пишет в _asr_model_state['error']) вместо исключения,
    чтобы вызывающий код мог единообразно ответить клиенту."""
    if not zipfile.is_zipfile(zip_path):
        msg = "файл повреждён или не является zip-архивом Vosk-модели"
        logger.warning(f"[transcribe] {msg}")
        _asr_model_state["error"] = msg
        return False

    extract_tmp = ASR_MODEL_EXTRACTED_DIR + ".part"
    if os.path.isdir(extract_tmp):
        shutil.rmtree(extract_tmp, ignore_errors=True)
    with zipfile.ZipFile(zip_path) as zf:
        zf.extractall(os.path.dirname(ASR_MODEL_EXTRACTED_DIR))
    # Архив Vosk распаковывается в папку с именем внутри zip
    # (vosk-model-small-ru-0.22) — приводим её к ожидаемому пути.
    extracted_name = None
    with zipfile.ZipFile(zip_path) as zf:
        top_level = {p.split("/")[0] for p in zf.namelist() if p}
        if len(top_level) == 1:
            extracted_name = top_level.pop()
    actual_dir = os.path.join(os.path.dirname(
        ASR_MODEL_EXTRACTED_DIR), extracted_name) if extracted_name else None
    if actual_dir and os.path.isdir(actual_dir) and actual_dir != ASR_MODEL_EXTRACTED_DIR:
        if os.path.isdir(ASR_MODEL_EXTRACTED_DIR):
            shutil.rmtree(ASR_MODEL_EXTRACTED_DIR, ignore_errors=True)
        os.replace(actual_dir, ASR_MODEL_EXTRACTED_DIR)

    if not (os.path.isdir(ASR_MODEL_EXTRACTED_DIR) and os.listdir(ASR_MODEL_EXTRACTED_DIR)):
        msg = "в архиве не нашлась папка модели — это точно Vosk-модель?"
        logger.warning(f"[transcribe] {msg}")
        _asr_model_state["error"] = msg
        return False

    global _vosk_model
    with _asr_model_lock:
        _vosk_model = None  # сбрасываем закешированную старую модель, если была
    _asr_model_state["ready"] = True
    _asr_model_state["error"] = None
    return True


def ensure_asr_model_cached():
    """Качает и распаковывает Vosk-модель один раз, с прогрессом в
    _asr_model_state (см. /api/transcribe/model-status). Не блокирует
    остальной бридж — вызывается в фоновом потоке."""
    if os.path.isdir(ASR_MODEL_EXTRACTED_DIR) and os.listdir(ASR_MODEL_EXTRACTED_DIR):
        _asr_model_state["ready"] = True
        return True
    with _asr_model_lock:
        if os.path.isdir(ASR_MODEL_EXTRACTED_DIR) and os.listdir(ASR_MODEL_EXTRACTED_DIR):
            _asr_model_state["ready"] = True
            return True
        if _asr_model_state["downloading"]:
            return False
        _ensure_asr_download_dir()
        _asr_model_state.update(
            {"downloading": True, "error": None, "downloadedBytes": 0, "totalBytes": 0})

    tmp_path = ASR_MODEL_CACHE_FILE + ".part"
    timeout = int(os.getenv("ASR_MODEL_DOWNLOAD_TIMEOUT", "60"))
    max_retries = int(os.getenv("ASR_MODEL_DOWNLOAD_RETRIES", "5"))
    try:
        logger.info(
            f"[transcribe] downloading Vosk model from {ASR_DOWNLOAD_URL} (~40MB, one-time)…")
        total = 0
        attempt = 0
        while True:
            downloaded_so_far = os.path.getsize(
                tmp_path) if os.path.exists(tmp_path) else 0
            headers = {"User-Agent": "Mozilla/5.0"}
            resume = downloaded_so_far > 0
            if resume:
                headers["Range"] = f"bytes={downloaded_so_far}-"
            req = urllib.request.Request(ASR_DOWNLOAD_URL, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    if resume and resp.status != 206:
                        downloaded_so_far = 0
                        mode = "wb"
                    else:
                        mode = "ab" if resume else "wb"
                    content_length = resp.getheader("Content-Length")
                    if content_length:
                        total = downloaded_so_far + \
                            int(content_length) if (
                                resume and resp.status == 206) else int(content_length)
                    _asr_model_state["totalBytes"] = total
                    downloaded = downloaded_so_far
                    _asr_model_state["downloadedBytes"] = downloaded
                    with open(tmp_path, mode) as f:
                        while True:
                            chunk = resp.read(1024 * 256)
                            if not chunk:
                                break
                            f.write(chunk)
                            downloaded += len(chunk)
                            _asr_model_state["downloadedBytes"] = downloaded
                break
            except (socket.timeout, TimeoutError, ConnectionError, urllib.error.URLError) as e:
                attempt += 1
                if attempt > max_retries:
                    raise
                logger.warning(
                    f"[transcribe] transient network error ({e}), retry {attempt}/{max_retries}…")
                time.sleep(min(2 ** attempt, 30))
                continue

        if not zipfile.is_zipfile(tmp_path):
            os.remove(tmp_path)
            msg = "скачанный файл повреждён (не zip) — попробуйте ещё раз"
            logger.warning(f"[transcribe] {msg}")
            _asr_model_state["error"] = msg
            return False

        # Распаковка — общий код с ручным импортом, см. _install_vosk_model_from_zip.
        if not _install_vosk_model_from_zip(tmp_path):
            os.remove(tmp_path)
            return False

        os.remove(tmp_path)
        logger.info("[transcribe] Vosk model ready")
        return True
    except Exception as e:
        logger.warning(f"[transcribe] model download failed: {e}")
        _asr_model_state["error"] = str(e)
        return False
    finally:
        if os.path.exists(tmp_path) and not _asr_model_state.get("ready"):
            try:
                os.remove(tmp_path)
            except Exception:
                pass
        _asr_model_state["downloading"] = False


def delete_asr_model():
    global _vosk_model
    with _asr_model_lock:
        _vosk_model = None
        if os.path.isdir(ASR_MODEL_EXTRACTED_DIR):
            shutil.rmtree(ASR_MODEL_EXTRACTED_DIR, ignore_errors=True)
        if os.path.exists(ASR_MODEL_CACHE_FILE):
            try:
                os.remove(ASR_MODEL_CACHE_FILE)
            except Exception:
                pass
        _asr_model_state.update(
            {"ready": False, "error": None, "downloadedBytes": 0, "totalBytes": 0})


def _get_vosk_model():
    """Ленивая инициализация — Model(dir) читает граф с диска и держит его в
    памяти, поэтому создаём один раз и переиспользуем между сообщениями."""
    global _vosk_model
    if _vosk_model is not None:
        return _vosk_model
    with _asr_model_lock:
        if _vosk_model is None:
            from org.vosk import Model
            _vosk_model = Model(ASR_MODEL_EXTRACTED_DIR)
        return _vosk_model


def _decode_audio_to_pcm16(audio_bytes: bytes) -> bytes:
    """Декодирует OGG/Opus (или любой формат, который умеет сам Android) в
    сырой PCM16 mono 16kHz средствами платформы — android.media.
    MediaExtractor + MediaCodec. Это НЕ работает на десктопе (python
    bridge.py напрямую) — там просто бросится ImportError, вызывающий код
    ловит это и уходит на fallback (внешний сервер, если настроен)."""
    from java.io import File, FileOutputStream
    from android.media import (MediaExtractor, MediaCodec, MediaFormat,
                               MediaCodecList, MediaCodecInfo)

    tmp_in = os.path.join(os.path.dirname(
        SESSION_FILE), f"_asr_in_{uuid.uuid4().hex}.ogg")
    with open(tmp_in, "wb") as f:
        f.write(audio_bytes)

    extractor = MediaExtractor()
    pcm_chunks = []
    try:
        extractor.setDataSource(tmp_in)
        track_format = None
        track_index = -1
        for i in range(extractor.getTrackCount()):
            fmt = extractor.getTrackFormat(i)
            mime = fmt.getString(MediaFormat.KEY_MIME)
            if mime and mime.startswith("audio/"):
                track_format = fmt
                track_index = i
                break
        if track_index < 0:
            raise RuntimeError("audio track not found")
        extractor.selectTrack(track_index)

        mime = track_format.getString(MediaFormat.KEY_MIME)
        codec = MediaCodec.createDecoderByType(mime)
        codec.configure(track_format, None, None, 0)
        codec.start()

        input_done = False
        output_done = False
        timeout_us = 10000

        while not output_done:
            if not input_done:
                in_idx = codec.dequeueInputBuffer(timeout_us)
                if in_idx >= 0:
                    in_buf = codec.getInputBuffer(in_idx)
                    sample_size = extractor.readSampleData(in_buf, 0)
                    if sample_size < 0:
                        codec.queueInputBuffer(
                            in_idx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        input_done = True
                    else:
                        pts = extractor.getSampleTime()
                        codec.queueInputBuffer(in_idx, 0, sample_size, pts, 0)
                        extractor.advance()

            info = MediaCodec.BufferInfo()
            out_idx = codec.dequeueOutputBuffer(info, timeout_us)
            if out_idx >= 0:
                out_buf = codec.getOutputBuffer(out_idx)
                out_buf.rewind()
                # Chaquopy: java.nio.ByteBuffer.get(byte[]) читает буфер в
                # Java-массив, который затем прозрачно конвертируется в
                # Python bytes.
                arr = bytearray(info.size)
                out_buf.get(arr)
                pcm_chunks.append(bytes(arr))
                codec.releaseOutputBuffer(out_idx, False)
                if info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM:
                    output_done = True
            elif out_idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED:
                pass

        codec.stop()
        codec.release()
    finally:
        extractor.release()
        try:
            os.remove(tmp_in)
        except Exception:
            pass

    return b"".join(pcm_chunks)


def _run_transcribe_ondevice(audio_bytes: bytes) -> str:
    """Полный офлайн-путь: decode (MediaCodec) -> Vosk. Бросает исключение,
    если модель не готова или декод/распознавание не удались — вызывающий
    код сам решает про fallback."""
    if not _asr_model_state.get("ready"):
        raise RuntimeError("модель ещё не скачана")
    from org.vosk import Recognizer
    from java import jarray, jbyte
    model = _get_vosk_model()
    pcm = _decode_audio_to_pcm16(audio_bytes)
    if not pcm:
        raise RuntimeError("не удалось декодировать аудио")
    rec = Recognizer(model, 16000.0)
    rec.acceptWaveForm(jarray(jbyte)(pcm), len(pcm))
    result = json.loads(rec.getFinalResult())
    return (result.get("text") or "").strip()


def _install_whisper_model_from_file(src_path: str) -> bool:
    """Общая часть между скачиванием (ensure_whisper_model_cached) и ручным
    импортом (import_ondevice_model): переносит .bin на финальное место и
    сбрасывает закешированную в WhisperBridge (Kotlin) модель — иначе при
    импорте новой модели поверх старой WhisperBridge не заметит подмену
    файла по тому же пути и продолжит использовать старые веса из памяти."""
    _size = os.path.getsize(src_path) if os.path.isfile(src_path) else -1
    logger.debug(
        f"[transcribe][debug] _install_whisper_model_from_file: src={src_path} size={_size} bytes")
    if not os.path.isfile(src_path) or _size < 1024 * 1024:
        msg = "файл слишком маленький — это точно ggml-модель Whisper?"
        logger.warning(f"[transcribe] {msg}")
        _whisper_model_state["error"] = msg
        return False
    with open(src_path, "rb") as f:
        head = f.read(64)
    magic = head[:4]
    logger.debug(
        f"[transcribe][debug] first 64 bytes (repr): {head!r}")
    # ВАЖНО: магическое число GGML — это uint32 0x67676d6c, записанный в
    # файл little-endian. На диске это даёт байты 6c 6d 67 67, т.е. текст
    # "lmgg", а НЕ буквальное "ggml" — раньше здесь было неверное сравнение
    # (сравнивали с "ggml" напрямую), из-за чего валидные GGML-модели
    # ошибочно отбраковывались. Проверяем оба варианта на случай, если
    # где-то встретится файл, где магия записана как обычная ASCII-строка.
    if magic not in (b"lmgg", b"ggml"):
        msg = "файл не похож на GGML-модель whisper.cpp (нет сигнатуры 'ggml'/'lmgg' в начале)"
        logger.warning(
            f"[transcribe] {msg} | magic_got={magic!r} magic_expected=b'lmgg' or b'ggml'")
        _whisper_model_state["error"] = msg
        # Кладём hex первых 64 байт в state, чтобы можно было посмотреть
        # содержимое скачанного файла прямо из debug-консоли UI, без
        # доступа к серверным логам/файловой системе устройства.
        _whisper_model_state["debugHeaderHex"] = head.hex()
        return False
    if src_path != WHISPER_MODEL_FILE:
        os.replace(src_path, WHISPER_MODEL_FILE)
    try:
        from com.suscersal.maxclient import WhisperBridge
        WhisperBridge.releaseModel()
    except Exception:
        pass  # десктоп / модель ещё не грузилась — нечего сбрасывать
    _whisper_model_state["ready"] = True
    _whisper_model_state["error"] = None
    _whisper_model_state["debugHeaderHex"] = None
    return True


def ensure_whisper_model_cached():
    """Качает ggml-small.bin один раз, с прогрессом в _whisper_model_state
    (см. /api/transcribe/model-status). Не блокирует остальной бридж —
    вызывается в фоновом потоке. В отличие от ensure_asr_model_cached (Vosk)
    файл ничего не распаковывает — .bin используется как есть."""
    if os.path.isfile(WHISPER_MODEL_FILE) and os.path.getsize(WHISPER_MODEL_FILE) > 0:
        _whisper_model_state["ready"] = True
        return True
    with _whisper_model_lock:
        if os.path.isfile(WHISPER_MODEL_FILE) and os.path.getsize(WHISPER_MODEL_FILE) > 0:
            _whisper_model_state["ready"] = True
            return True
        if _whisper_model_state["downloading"]:
            return False
        _ensure_asr_download_dir()  # та же директория, что и у Vosk-модели

        # Если .part остался от неудачной попытки и это явно не GGML
        # (например, HTML-страница ошибки/редиректа от сети или CDN),
        # выкидываем его — иначе resume-логика ниже примет его за валидное
        # начало файла и докачает поверх мусора.
        _tmp_check = WHISPER_MODEL_FILE + ".part"
        if os.path.exists(_tmp_check):
            _part_size = os.path.getsize(_tmp_check)
            with open(_tmp_check, "rb") as _f:
                _head = _f.read(4)
            logger.debug(
                f"[transcribe][debug] found existing .part: size={_part_size} magic={_head!r}")
            if _head not in (b"lmgg", b"ggml"):
                logger.warning(
                    "[transcribe] stale/corrupt .part file found (not GGML), removing before retry")
                try:
                    os.remove(_tmp_check)
                except Exception:
                    pass
        _whisper_model_state.update(
            {"downloading": True, "error": None, "downloadedBytes": 0, "totalBytes": 0})

    tmp_path = WHISPER_MODEL_FILE + ".part"
    timeout = int(os.getenv("ASR_MODEL_DOWNLOAD_TIMEOUT", "60"))
    max_retries = int(os.getenv("ASR_MODEL_DOWNLOAD_RETRIES", "5"))
    try:
        logger.info(
            f"[transcribe] downloading Whisper model from {WHISPER_DOWNLOAD_URL} (~466MB, one-time)…")
        total = 0
        attempt = 0
        while True:
            downloaded_so_far = os.path.getsize(
                tmp_path) if os.path.exists(tmp_path) else 0
            headers = {"User-Agent": "Mozilla/5.0"}
            resume = downloaded_so_far > 0
            if resume:
                headers["Range"] = f"bytes={downloaded_so_far}-"
            req = urllib.request.Request(WHISPER_DOWNLOAD_URL, headers=headers)
            logger.debug(
                f"[transcribe][debug] request attempt={attempt} resume={resume} "
                f"downloaded_so_far={downloaded_so_far} headers={headers}")
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    logger.debug(
                        f"[transcribe][debug] response status={resp.status} "
                        f"content-type={resp.getheader('Content-Type')!r} "
                        f"content-length={resp.getheader('Content-Length')!r} "
                        f"final_url={resp.geturl()!r}")
                    if resume and resp.status != 206:
                        downloaded_so_far = 0
                        mode = "wb"
                    else:
                        mode = "ab" if resume else "wb"
                    content_length = resp.getheader("Content-Length")
                    if content_length:
                        total = downloaded_so_far + \
                            int(content_length) if (
                                resume and resp.status == 206) else int(content_length)
                    _content_type = resp.getheader("Content-Type") or ""
                    if "html" in _content_type.lower() or "text" in _content_type.lower():
                        logger.warning(
                            f"[transcribe][debug] SUSPICIOUS content-type "
                            f"({_content_type!r}) — сервер, вероятно, вернул "
                            f"HTML-страницу (блокировка/редирект/логин) вместо .bin")
                    _whisper_model_state["totalBytes"] = total
                    downloaded = downloaded_so_far
                    _whisper_model_state["downloadedBytes"] = downloaded
                    with open(tmp_path, mode) as f:
                        while True:
                            chunk = resp.read(1024 * 256)
                            if not chunk:
                                break
                            f.write(chunk)
                            downloaded += len(chunk)
                            _whisper_model_state["downloadedBytes"] = downloaded
                break
            except (socket.timeout, TimeoutError, ConnectionError, urllib.error.URLError) as e:
                attempt += 1
                if attempt > max_retries:
                    raise
                logger.warning(
                    f"[transcribe] transient network error ({e}), retry {attempt}/{max_retries}…")
                time.sleep(min(2 ** attempt, 30))
                continue

        # Простая проверка целостности — ggml-файлы весят сотни МБ, битый/
        # оборванный докачанный файл почти наверняка меньше ожидаемого total.
        logger.debug(
            f"[transcribe][debug] download loop finished: "
            f"final_size={os.path.getsize(tmp_path) if os.path.exists(tmp_path) else -1} "
            f"expected_total={total}")
        if total and os.path.getsize(tmp_path) < total:
            msg = "скачивание модели прервалось — попробуйте ещё раз"
            logger.warning(f"[transcribe] {msg}")
            _whisper_model_state["error"] = msg
            return False

        if not _install_whisper_model_from_file(tmp_path):
            return False
        logger.info("[transcribe] Whisper model ready")
        return True
    except Exception as e:
        logger.warning(f"[transcribe] Whisper model download failed: {e}")
        _whisper_model_state["error"] = str(e)
        return False
    finally:
        if os.path.exists(tmp_path) and not _whisper_model_state.get("ready"):
            try:
                os.remove(tmp_path)
            except Exception:
                pass
        _whisper_model_state["downloading"] = False


def delete_whisper_model():
    with _whisper_model_lock:
        try:
            from com.suscersal.maxclient import WhisperBridge
            WhisperBridge.releaseModel()
        except Exception:
            pass  # десктоп / модель не грузилась — нечего освобождать
        if os.path.exists(WHISPER_MODEL_FILE):
            try:
                os.remove(WHISPER_MODEL_FILE)
            except Exception:
                pass
        _whisper_model_state.update(
            {"ready": False, "error": None, "downloadedBytes": 0, "totalBytes": 0})


def _run_transcribe_ondevice_whisper(audio_bytes: bytes, language: str = "ru") -> str:
    """Офлайн-путь через Whisper: decode (MediaCodec, тот же helper, что и
    для Vosk) -> сырой PCM16 напрямую в JNI (WhisperBridge, собственная
    сборка whisper.cpp — см. android/app/src/main/cpp). В отличие от
    прежней AAR-обёртки не нужен ни Android Context, ни промежуточный WAV-
    файл — whisper_full принимает float32 PCM, в который JNI-код сам
    конвертирует наши PCM16LE-байты. Даёт заметно более точный результат,
    чем Vosk, но модель тяжелее и инференс медленнее. Бросает исключение,
    если модель ещё не скачана/не импортирована или декод/распознавание не
    удались — вызывающий код сам решает про fallback (напр. на Vosk или
    внешний сервер).

    ВАЖНО про таймаут: он передаётся сюда третьим аргументом в
    WhisperBridge.transcribe и реализован внутри whisper_jni.cpp через
    штатный abort_callback whisper.cpp. Обёртка этой функции в
    ThreadPoolExecutor(...).result(timeout=...) в /api/transcribe САМА ПО
    СЕБЕ таймаут не гарантирует — пока идёт нативный whisper_full(), поток
    держит GIL, и Python-таймер не может выполниться раньше, чем сам
    вызов закончится. Реальный обрыв обеспечивает только native-часть."""
    logger.debug(
        f"[transcribe][debug] whisper start: audio_bytes={len(audio_bytes)} "
        f"language={language!r} model_ready={_whisper_model_state.get('ready')} "
        f"model_file={WHISPER_MODEL_FILE} "
        f"model_exists={os.path.exists(WHISPER_MODEL_FILE)}")
    if not _whisper_model_state.get("ready"):
        raise RuntimeError("модель ещё не скачана")
    from com.suscersal.maxclient import WhisperBridge
    from java import jarray, jbyte

    _set_transcribe_progress(
        "decode", f"декодируем {len(audio_bytes)} байт аудио (MediaCodec)…")
    pcm = _decode_audio_to_pcm16(audio_bytes)
    logger.debug(
        f"[transcribe][debug] decoded PCM16: {len(pcm) if pcm else 0} bytes "
        f"(~{(len(pcm) / 2 / 16000):.1f}s at 16kHz mono, if that's the decoder's output rate)")
    if not pcm:
        _set_transcribe_progress(
            "error", "декодирование не дало данных (пустой PCM)")
        raise RuntimeError("не удалось декодировать аудио")
    _set_transcribe_progress(
        "decode", f"декодировано {len(pcm)} байт PCM (~{len(pcm)/2/16000:.1f}с)")

    _set_transcribe_progress(
        "model_load", "загружаем/переиспользуем контекст модели в JNI "
        "(первый вызов может быть медленным — чтение ~190МБ с диска)…")
    # Отдельный вызов ДО transcribe() — специально для диагностики: раньше
    # "загрузка модели в память" (nativeInitContext, без таймаута) и "сам
    # инференс" (whisper_full, с abort_callback) были слиты в один
    # HTTP-невидимый вызов, и мы не могли понять, где именно зависание.
    # Если код завис здесь — значит проблема в nativeInitContext, а не в
    # whisper_full/abort_callback (и наш JNI-фикс тут ни при чём).
    _model_t0 = time.time()
    already_loaded = WhisperBridge.isModelLoaded(WHISPER_MODEL_FILE)
    loaded_ok = WhisperBridge.loadModel(WHISPER_MODEL_FILE)
    _model_load_sec = round(time.time() - _model_t0, 1)
    _set_transcribe_progress(
        "model_load",
        f"loadModel() вернулся за {_model_load_sec}с "
        f"(already_loaded_before={already_loaded}, ok={loaded_ok})")
    if not loaded_ok:
        raise RuntimeError(
            f"WhisperBridge.loadModel вернул false после {_model_load_sec}с — "
            f"nativeInitContext не смог загрузить модель")

    # Оставляем небольшой запас (2с) до TRANSCRIBE_ONDEVICE_TIMEOUT, чтобы
    # native abort_callback успел сработать и вернуть исключение раньше,
    # чем внешний Python-таймаут (тот теперь просто подстраховка на случай
    # старой/непересобранной .so без abort_callback).
    _timeout_ms = max(1000, (TRANSCRIBE_ONDEVICE_TIMEOUT - 2) * 1000)
    _set_transcribe_progress(
        "inference", f"whisper_full() запущен, лимит {_timeout_ms}мс "
        "(модель уже загружена — сюда попадает только сам инференс)")
    text = WhisperBridge.transcribe(
        WHISPER_MODEL_FILE, jarray(jbyte)(pcm), language, _timeout_ms)
    logger.debug(
        f"[transcribe][debug] WhisperBridge.transcribe raw result: {text!r}")
    _set_transcribe_progress("done", f"результат: {len(text or '')} символов")
    return (text or "").strip()


def _load_transcribe_cache():
    try:
        with open(TRANSCRIBE_CACHE_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _save_transcribe_cache(cache: dict):
    try:
        # Простой лимит по размеру — не даём файлу расти бесконечно,
        # выкидываем самые старые записи (по порядку вставки в dict).
        if len(cache) > TRANSCRIBE_CACHE_LIMIT:
            for k in list(cache.keys())[: len(cache) - TRANSCRIBE_CACHE_LIMIT]:
                cache.pop(k, None)
        with open(TRANSCRIBE_CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump(cache, f, ensure_ascii=False)
    except Exception as e:
        logger.warning(f"[transcribe] failed to save cache: {e}")


def _get_cached_transcript(message_id):
    with _transcribe_cache_lock:
        cache = _load_transcribe_cache()
        return cache.get(str(message_id))


def _set_cached_transcript(message_id, text):
    with _transcribe_cache_lock:
        cache = _load_transcribe_cache()
        cache[str(message_id)] = {"text": text, "ts": time.time()}
        _save_transcribe_cache(cache)


def _download_audio_bytes(url: str) -> tuple:
    """Качает байты голосового сообщения по тому же URL, что использует
    фронтенд через /video-прокси (см. proxy_video выше). Возвращает
    (bytes, content_type)."""
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-S911B)",
            "Referer": "https://web.max.ru/",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = resp.read()
        content_type = resp.headers.get("Content-Type", "audio/ogg")
    return data, content_type


def _ondevice_model_state(engine: str = None) -> dict:
    """Состояние модели для выбранного (или текущего из настроек) движка —
    единая точка, откуда роуты берут прогресс/готовность, вместо того чтобы
    напрямую лезть в _asr_model_state/_whisper_model_state."""
    engine = engine or _get_transcribe_settings()["onDeviceEngine"]
    return _whisper_model_state if engine == "whisper" else _asr_model_state


def _ensure_ondevice_model_cached(engine: str = None) -> bool:
    engine = engine or _get_transcribe_settings()["onDeviceEngine"]
    if engine == "whisper":
        return ensure_whisper_model_cached()
    return ensure_asr_model_cached()


def _delete_ondevice_model(engine: str = None):
    engine = engine or _get_transcribe_settings()["onDeviceEngine"]
    if engine == "whisper":
        delete_whisper_model()
    else:
        delete_asr_model()


def _run_transcribe_ondevice_dispatch(audio_bytes: bytes, engine: str, language: str) -> str:
    """Зовёт нужный on-device движок по имени — единая точка входа для
    /api/transcribe, чтобы сам роут не знал деталей Vosk/Whisper."""
    if engine == "whisper":
        return _run_transcribe_ondevice_whisper(audio_bytes, language)
    return _run_transcribe_ondevice(audio_bytes)


def _run_transcribe_yandex(audio_bytes: bytes, content_type: str, cfg: dict) -> str:
    """Отправляет аудио в Yandex SpeechKit (stt:recognize, короткое
    аудио, синхронный REST). ВНИМАНИЕ: это сторонний облачный сервис —
    сырые байты голосового сообщения уходят на серверы Яндекса, а не
    остаются на устройстве/локальном сервере пользователя, как в режиме
    "custom". Раскрывай это в UI (например рядом с переключателем
    провайдера), не оставляй неявным."""
    api_key = cfg.get("yandexApiKey")
    if not api_key:
        raise RuntimeError(
            "Не задан TRANSCRIBE_YANDEX_API_KEY / yandexApiKey — нужен API-ключ Yandex Cloud (Api-Key)")

    lang = cfg.get("language") or "ru"
    lang = TRANSCRIBE_YANDEX_LANG_MAP.get(lang, lang)

    params = {"lang": lang}
    if cfg.get("yandexFolderId"):
        params["folderId"] = cfg["yandexFolderId"]
    # SpeedKit сам разбирается с ogg/opus (Telegram/WebRTC-голосовые обычно
    # именно такие) и wav — mime можно не указывать явно, но передадим,
    # если знаем контейнер, чтобы не гадал.
    if content_type:
        if "ogg" in content_type:
            params["format"] = "oggopus"
        elif "wav" in content_type:
            params["format"] = "lpcm"
            params["sampleRateHertz"] = "48000"

    url = TRANSCRIBE_YANDEX_URL + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(
        url,
        data=audio_bytes,
        headers={
            "Authorization": f"Api-Key {api_key}",
            "Content-Type": content_type or "application/octet-stream",
        },
        method="POST",
    )
    logger.info(
        "[transcribe][yandex] отправка аудио на api.cloud.yandex.net "
        "(сторонний сервис — не локальный/пользовательский сервер)")
    with urllib.request.urlopen(req, timeout=TRANSCRIBE_TIMEOUT) as resp:
        raw = resp.read().decode("utf-8")
    parsed = json.loads(raw)
    if parsed.get("error_code"):
        raise RuntimeError(
            f"Yandex SpeechKit: {parsed.get('error_code')} — {parsed.get('error_message')}")
    return (parsed.get("result") or "").strip()


def _run_transcribe_groq(audio_bytes: bytes, content_type: str, cfg: dict) -> str:
    """Отправляет аудио в Groq API (OpenAI-совместимый эндпоинт,
    whisper-large-v3-turbo на серверах Groq). ВНИМАНИЕ: сторонний облачный
    сервис — аудио уходит на api.groq.com, а не остаётся на устройстве.
    Быстрее и точнее on-device Whisper на слабом телефоне, есть бесплатный
    тариф — но лимиты всё равно есть, и это не твой сервер."""
    api_key = cfg.get("groqApiKey")
    if not api_key:
        raise RuntimeError(
            "Не задан TRANSCRIBE_GROQ_API_KEY / groqApiKey — нужен бесплатный API-ключ с console.groq.com")

    boundary = uuid.uuid4().hex
    ext = "ogg" if "ogg" in (content_type or "") else "webm" if "webm" in (
        content_type or "") else "wav" if "wav" in (content_type or "") else "bin"

    def _field(name, value):
        return (f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'
                f'{value}\r\n').encode("utf-8")

    body = b""
    body += _field("model", TRANSCRIBE_GROQ_MODEL)
    if cfg.get("language"):
        body += _field("language", cfg["language"])
    body += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
             f'filename="voice.{ext}"\r\nContent-Type: {content_type or "audio/ogg"}\r\n\r\n'
             ).encode("utf-8")
    body += audio_bytes
    body += f"\r\n--{boundary}--\r\n".encode("utf-8")

    req = urllib.request.Request(
        TRANSCRIBE_GROQ_URL,
        data=body,
        headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )
    logger.info(
        "[transcribe][groq] отправка аудио на api.groq.com "
        "(сторонний сервис — не локальный/пользовательский сервер)")
    with urllib.request.urlopen(req, timeout=TRANSCRIBE_TIMEOUT) as resp:
        raw = resp.read().decode("utf-8")
    parsed = json.loads(raw)
    if parsed.get("error"):
        raise RuntimeError(f"Groq API: {parsed['error']}")
    return (parsed.get("text") or "").strip()


def _run_transcribe(audio_bytes: bytes, content_type: str) -> str:
    """Отправляет аудио либо на локальный/свой Whisper-совместимый сервер
    (provider="custom", OpenAI /v1/audio/transcriptions, multipart/form-data),
    либо в облако Yandex SpeechKit (provider="yandex"), либо в Groq API
    (provider="groq") — оба последних сторонние сервисы, см.
    _run_transcribe_yandex / _run_transcribe_groq. Возвращает текст
    расшифровки. Бросает исключение при ошибке — вызывающий код сам решает,
    как её показать пользователю."""
    cfg = _get_transcribe_settings()

    if cfg.get("provider") == "yandex":
        return _run_transcribe_yandex(audio_bytes, content_type, cfg)
    if cfg.get("provider") == "groq":
        return _run_transcribe_groq(audio_bytes, content_type, cfg)

    boundary = uuid.uuid4().hex
    ext = "ogg" if "ogg" in (content_type or "") else "webm" if "webm" in (
        content_type or "") else "wav" if "wav" in (content_type or "") else "bin"

    def _field(name, value):
        return (f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'
                f'{value}\r\n').encode("utf-8")

    body = b""
    body += _field("model", cfg["model"])
    if cfg.get("language"):
        body += _field("language", cfg["language"])
    body += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
             f'filename="voice.{ext}"\r\nContent-Type: {content_type or "audio/ogg"}\r\n\r\n'
             ).encode("utf-8")
    body += audio_bytes
    body += f"\r\n--{boundary}--\r\n".encode("utf-8")

    req = urllib.request.Request(
        cfg["url"],
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=TRANSCRIBE_TIMEOUT) as resp:
        raw = resp.read().decode("utf-8")
    try:
        parsed = json.loads(raw)
        # OpenAI-совместимый ответ: {"text": "..."}
        return (parsed.get("text") or "").strip()
    except json.JSONDecodeError:
        # Некоторые серверы (напр. whisper.cpp --output-txt) отдают чистый
        # текст без JSON-обёртки — на этот случай тоже подстрахуемся.
        return raw.strip()


# --- On-device движок (Android): MediaPipe LLM Inference через Chaquopy ---
# На Android нет способа "просто попросить пользователя поставить Ollama" —
# поэтому здесь модель выполняется ПРЯМО в процессе приложения через
# com.google.mediapipe:tasks-genai (см. android/app/build.gradle) — Chaquopy
# позволяет дёргать этот Java-класс прямо из Python (`from com.google... import`).
# На обычном ПК (когда bridge.py запускают как python bridge.py, а не внутри
# APK) этот импорт просто упадёт — тогда используется fallback на внешний
# OpenAI-совместимый сервер (см. _get_scam_check_settings/url выше).
# Каталог доступных on-device моделей — все файлы лежат в твоём собственном
# зеркале https://github.com/suscersal/task_for_ai_maxclient (Git LFS), чтобы
# конечным пользователям не нужен был HF-токен. Пополняется вручную: качаешь
# нужный .task с HuggingFace (litert-community/*), заливаешь в репозиторий
# под тем же именем, что указано здесь в "file" — и модель сразу становится
# доступна для выбора в настройках.
ONDEVICE_REPO_RAW_BASE = (
    "https://media.githubusercontent.com/media/suscersal/"
    "task_for_ai_maxclient/refs/heads/main"
)
ONDEVICE_REPO_API_URL = (
    "https://api.github.com/repos/suscersal/task_for_ai_maxclient/contents"
)
_ondevice_catalog_cache = {"models": None, "fetchedAt": 0}
ONDEVICE_CATALOG_TTL = 600  # секунд — не дёргать GitHub API на каждый чих
# .task — Gemma/LLM-бандл (zip), .tflite — классификатор (single-file,
# BertNLClassifier/TextClassifier).
_KNOWN_EXTS = (".task", ".tflite")


def _fetch_ondevice_catalog(force=False):
    """Тянет актуальный список файлов моделей прямо из репозитория на
    GitHub вместо жёстко прописанного словаря — любой .task/.tflite,
    залитый в репо, сразу становится доступен без правки кода. Кешируется
    на ONDEVICE_CATALOG_TTL секунд (лимит GitHub API без токена — 60
    запросов/час на IP)."""
    now = time.time()
    if not force and _ondevice_catalog_cache["models"] is not None \
            and now - _ondevice_catalog_cache["fetchedAt"] < ONDEVICE_CATALOG_TTL:
        return _ondevice_catalog_cache["models"]

    models = {}
    try:
        req = urllib.request.Request(
            ONDEVICE_REPO_API_URL,
            headers={"User-Agent": "maxclient-bridge",
                     "Accept": "application/vnd.github+json"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            entries = json.loads(resp.read().decode("utf-8"))
        for entry in entries:
            name = entry.get("name", "")
            if entry.get("type") != "file":
                continue
            if not name.lower().endswith(_KNOWN_EXTS):
                continue
            model_id = os.path.splitext(name)[0]
            kind = "llm" if name.lower().endswith(".task") else "classifier"
            models[model_id] = {
                "label": name,
                "file": name,
                "size": entry.get("size") or 0,
                "kind": kind,
            }
    except Exception as e:
        logger.warning(
            f"[scam-check] failed to fetch model catalog from repo: {e}")
        if _ondevice_catalog_cache["models"] is not None:
            return _ondevice_catalog_cache["models"]
        return {}

    if models:
        _ondevice_catalog_cache["models"] = models
        _ondevice_catalog_cache["fetchedAt"] = now
    return models or _ondevice_catalog_cache["models"] or {}


def _ondevice_models():
    """Заменяет прежний статичный ONDEVICE_MODELS — используется везде,
    где раньше читался словарь напрямую."""
    return _fetch_ondevice_catalog()


DEFAULT_ONDEVICE_MODEL_ID = os.getenv(
    "DEFAULT_ONDEVICE_MODEL_ID", "gemma3-1b-it-int4")


def _current_ondevice_model_id():
    return _get_scam_check_settings()["onDeviceModelId"]


def _model_file_path(model_id=None):
    model_id = model_id or _current_ondevice_model_id()
    info = _ondevice_models().get(
        model_id, _ondevice_models()[DEFAULT_ONDEVICE_MODEL_ID])
    override = os.getenv("GEMMA_MODEL_FILE")
    if override:
        # Явный override через переменную окружения (например, для отладки
        # локальной сборкой) имеет приоритет над каталогом.
        return override
    return os.path.join(os.path.dirname(SESSION_FILE), info["file"])


def _model_download_url(model_id=None):
    model_id = model_id or _current_ondevice_model_id()
    info = _ondevice_models().get(
        model_id, _ondevice_models()[DEFAULT_ONDEVICE_MODEL_ID])
    override = os.getenv("GEMMA_MODEL_DOWNLOAD_URL")
    if override:
        return override
    return f"{ONDEVICE_REPO_RAW_BASE}/{info['file']}?download=true"


# --- Поиск уже скачанной модели на устройстве (напр. в Downloads) ---
# Многие пользователи качают .task вручную из браузера (по прямой ссылке на
# HuggingFace) ДО того, как включат проверку в приложении — файл в 500-800 МБ
# у них уже лежит в Downloads, и заново тянуть его через приложение — лишний
# трафик и время. Здесь НЕ полноценный SAF document-picker (ACTION_OPEN_
# DOCUMENT с системным диалогом выбора файла) — тот открывается Activity на
# Kotlin/Java-стороне и возвращает content://-Uri, а bridge.py у нас видит
# только обычный Context, без Activity/ActivityResultLauncher. Поэтому здесь
# реализован практичный эквивалент: обычное сканирование файловой системы по
# директориям, куда Android разрешает читать без дополнительного диалога
# (собственная песочница приложения + публичная папка Download, доступная на
# большинстве прошивок для чтения по имени файла даже под scoped storage).
# Если понадобится честный SAF-пикер с системным диалогом — это уже требует
# правки на Kotlin-стороне (регистрация ActivityResultContracts.OpenDocument
# и передача выбранного Uri сюда через новый мост); дай знать, если нужно —
# добавлю недостающий кусочек на Kotlin и точку входа под него здесь.
def _candidate_scan_dirs():
    dirs = []
    seen = set()

    def _add(path):
        if path and path not in seen:
            seen.add(path)
            dirs.append(path)

    if _android_context is not None:
        try:
            ext_files = _android_context.getExternalFilesDir(None)
            if ext_files is not None:
                _add(str(ext_files.getAbsolutePath()))
        except Exception as e:
            logger.warning(
                f"[scam-check][scan-local] getExternalFilesDir failed: {e}")
        try:
            from android.os import Environment
            downloads = Environment.getExternalStoragePublicDirectory(
                Environment.DIRECTORY_DOWNLOADS)
            if downloads is not None:
                _add(str(downloads.getAbsolutePath()))
        except Exception as e:
            logger.warning(
                f"[scam-check][scan-local] Environment.DIRECTORY_DOWNLOADS failed: {e}")
    # Запасные варианты на случай, если Java-путь выше недоступен (например,
    # на некоторых прошивках/десктопе) — стандартные пути известны заранее.
    for p in ("/storage/emulated/0/Download", "/sdcard/Download"):
        _add(p)
    # Модель могли скачать браузером в подпапку загрузок, а мессенджером —
    # в свою папку с вложениями; заглядываем на 1 уровень вглубь тоже.
    extra = []
    for base in list(dirs):
        for sub in ("Telegram", "Telegram Downloads", "Browser"):
            extra.append(os.path.join(base, sub))
    for p in extra:
        _add(p)
    return dirs


def _guess_model_id_for_file(filename: str, size: int):
    """Пытается понять, какой модели из ONDEVICE_MODELS соответствует
    найденный на диске файл — сперва по точному размеру (надёжнее всего),
    потом по имени файла."""
    for model_id, info in _ondevice_models().items():
        if info.get("size") and size == info["size"]:
            return model_id
    fname_lower = filename.lower()
    for model_id, info in _ondevice_models().items():
        if fname_lower == info["file"].lower():
            return model_id
    for model_id, info in _ondevice_models().items():
        stem = os.path.splitext(info["file"])[0].lower()
        if stem in fname_lower:
            return model_id
    return None


def scan_for_local_task_files():
    """Ищет ЛЮБЫЕ *.task/*.tflite файлы в известных доступных директориях
    (не только совпадающие с каталогом _ondevice_models() — пользователь мог
    скачать модель вручную) и для каждого сразу проверяет, валидный ли это
    файл, и на какую модель из каталога он похож. .task проверяется на
    zip-бандл (формат Gemma/LLM); .tflite — единый flatbuffer-файл, не zip,
    так что для него просто проверяем, что он непустой."""
    results = []
    seen_paths = set()
    for d in _candidate_scan_dirs():
        try:
            if not os.path.isdir(d):
                continue
            for name in os.listdir(d):
                name_lower = name.lower()
                is_task = name_lower.endswith(".task")
                is_tflite = name_lower.endswith(".tflite")
                if not is_task and not is_tflite:
                    continue
                full = os.path.join(d, name)
                if full in seen_paths or not os.path.isfile(full):
                    continue
                seen_paths.add(full)
                try:
                    size = os.path.getsize(full)
                except OSError:
                    continue
                valid = zipfile.is_zipfile(full) if is_task else size > 0
                results.append({
                    "path": full,
                    "name": name,
                    "size": size,
                    "validZip": valid,
                    "matchedModelId": _guess_model_id_for_file(name, size) if valid else None,
                })
        except OSError as e:
            logger.warning(
                f"[scam-check][scan-local] listdir({d}) failed: {e}")
    return results


def _try_use_local_task_file(model_id=None) -> bool:
    """Если валидный .task, соответствующий текущей выбранной модели, уже
    лежит где-то в Downloads/песочнице — копирует его на место скачанной
    модели вместо похода в сеть. Возвращает True, если подставили локальный
    файл (скачивание можно пропустить)."""
    model_id = model_id or _current_ondevice_model_id()
    dest = _model_file_path(model_id)
    if os.path.exists(dest):
        return True
    for candidate in scan_for_local_task_files():
        if candidate["validZip"] and candidate["matchedModelId"] == model_id:
            try:
                logger.info(
                    f"[scam-check] found matching local file {candidate['path']} "
                    f"for model {model_id}, copying instead of downloading")
                tmp_dest = dest + ".part"
                shutil.copy2(candidate["path"], tmp_dest)
                os.replace(tmp_dest, dest)
                _model_download_state.update({
                    "downloading": False, "ready": True, "error": None,
                    "downloadedBytes": candidate["size"], "totalBytes": candidate["size"],
                })
                return True
            except OSError as e:
                logger.warning(
                    f"[scam-check] failed to copy local candidate: {e}")
    return False


_android_context = None
_llm_engine = None
_llm_engine_lock = threading.Lock()
# MediaPipe LlmInference НЕ поддерживает параллельные вызовы generateResponse
# на одном экземпляре движка — одновременный вызов из живой проверки входящих
# сообщений и из фонового скана чата (scan-all) виснет/крашит нативный код.
# Этим локом сериализуем ВСЕ обращения к движку, из какого бы места (одиночная
# проверка, scan-all) они ни пришли.
_llm_call_lock = threading.Lock()
_model_download_lock = threading.Lock()
_model_download_state = {
    "downloading": False,
    "ready": False,
    "error": None,
    "downloadedBytes": 0,
    "totalBytes": 0,
}


def _fix_thread_classloader():
    """Chaquopy: динамический импорт произвольных Java-пакетов
    (`from org.vosk import ...`, `from com.google.mediapipe... import ...`)
    работает через java-рефлексию текущего потока, а она смотрит на
    Thread.currentThread().getContextClassLoader(). У ГЛАВНОГО потока
    приложения этот classloader настроен правильно и видит все зависимости
    из build.gradle. Но у ЛЮБОГО другого потока — сырой Kotlin Thread{},
    Python threading.Thread(...), воркер-поток Flask (threaded=True) —
    он может быть не тем (или системным), и тогда ЛЮБОЙ импорт внешнего
    Java-класса падает с обманчивым 'No module named com/org' (объект
    существует, просто конкретный поток его не видит).
    Лечится выставлением classloader вручную из Android Context, который
    его точно видит. Вызывать в начале каждого потока/запроса, который
    может делать `from <java.package> import ...`. Без Android (десктоп)
    просто ничего не делает."""
    if _android_context is None:
        return
    try:
        from java.lang import Thread as _JThread
        cl = _android_context.getClassLoader()
        _JThread.currentThread().setContextClassLoader(cl)
    except Exception as e:
        logger.debug(f"[classloader-fix] skipped: {e}")


def _java_import_diagnostics() -> dict:
    """Диагностика для дебаг-консоли: показывает, ЧТО именно недоступно.
    android.os.Build — встроен в саму систему Android и обязан
    импортироваться ВСЕГДА, если Chaquopy вообще видит хоть какие-то Java-
    классы. org.vosk / com.google.mediapipe — из наших зависимостей в
    build.gradle. Если системный класс тоже не виден — дело в
    classloader/потоке. Если системный виден, а зависимость нет — она
    физически не попала в APK (не тот groupId/version, R8 её выпилил,
    старая сборка на устройстве и т.п.)."""
    result = {
        "androidContextSet": _android_context is not None,
        "threadName": None,
        "contextClassLoader": None,
    }
    try:
        from java.lang import Thread as _JThread
        t = _JThread.currentThread()
        result["threadName"] = str(t.getName())
        cl = t.getContextClassLoader()
        result["contextClassLoader"] = str(cl) if cl is not None else None
    except Exception as e:
        result["threadInfoError"] = str(e)

    def _try(label, fn):
        try:
            fn()
            result[label] = "OK"
        except Exception as e:
            result[label] = f"FAIL: {type(e).__name__}: {e}"

    _try("system_android_os_Build", lambda: __import__(
        "android.os", fromlist=["Build"]))
    _try("dep_org_vosk", lambda: __import__(
        "org.vosk", fromlist=["Model"]))
    _try("dep_mediapipe_genai", lambda: __import__(
        "com.google.mediapipe.tasks.genai.llminference", fromlist=["LlmInference"]))
    _try("dep_whisper_bridge", lambda: __import__(
        "com.suscersal.maxclient", fromlist=["WhisperBridge"]))

    logger.warning(f"[java-diag] {json.dumps(result, ensure_ascii=False)}")
    print(f"[java-diag] {json.dumps(result, ensure_ascii=False)}")
    return result


def set_android_context(ctx):
    """Вызывается один раз из bridge_launcher.start_server() сразу после
    импорта модуля — Context нужен MediaPipe для инициализации модели.
    На десктопе (python bridge.py напрямую) никогда не вызывается — ничего
    страшного, просто останется None и on-device движок не заработает."""
    global _android_context
    _android_context = ctx
    _fix_thread_classloader()
    # Если проверка уже была включена в прошлый раз — начинаем качать модель
    # сразу в фоне, не дожидаясь первого сообщения.
    if _get_scam_check_settings()["enabled"]:
        threading.Thread(target=ensure_gemma_model_cached, daemon=True).start()
    # On-device распознавание отключено (расшифровка теперь только через
    # внешний провайдер) — модель Vosk/Whisper при старте больше не качаем.


def _classloader_fix_before_request():
    # Каждый HTTP-запрос в Flask (threaded=True) обслуживается СВОИМ
    # потоком — без этого хука on-device вызовы (Vosk/MediaPipe) внутри
    # обработчиков падали бы с тем же 'No module named org/com', даже
    # если set_android_context уже отработал на старте.
    _fix_thread_classloader()


def ensure_gemma_model_cached(model_id=None):
    """Качает .task-модель (несколько сотен МБ даже в 4-бит квантовании)
    один раз и кладёт её рядом с session.json, с прогрессом в
    _model_download_state (см. /api/scam-check/model-status). Если файл уже
    есть — не трогает сеть вообще. Не блокирует запуск бриджа — вызывается в
    фоновом потоке (см. set_android_context и /api/scam-check/settings).
    model_id — какую модель из _ondevice_models() качать; по умолчанию берётся
    текущий выбор пользователя из настроек."""
    model_file = _model_file_path(model_id)
    download_url = _model_download_url(model_id)
    if os.path.exists(model_file):
        _model_download_state["ready"] = True
        return True
    # Атомарно проверяем-и-выставляем "downloading" под локом — иначе
    # set_android_context (авто-старт при запуске бриджа) и ручной вызов
    # /api/scam-check/model/redownload могут оба проскочить проверку
    # "downloading" до того, как её выставит другой поток, и одновременно
    # писать в один и тот же .part-файл (двойной трафик, гонка на диске).
    with _model_download_lock:
        if os.path.exists(model_file):
            _model_download_state["ready"] = True
            return True
        if _model_download_state["downloading"]:
            return False
        # Прежде чем тянуть 500-800 МБ по сети — проверяем, нет ли уже
        # подходящего .task где-то в Downloads/песочнице (например,
        # пользователь скачал его вручную браузером раньше). Если нашли и
        # он проходит проверку на zip — просто копируем его на место,
        # экономя весь трафик и время скачивания.
        if _try_use_local_task_file(model_id):
            return True
        _model_download_state.update({
            "downloading": True, "error": None,
            "downloadedBytes": 0, "totalBytes": 0,
        })

    tmp_path = model_file + ".part"
    # Таймаут на КАЖДУЮ операцию сокета (не только на установку соединения,
    # но и на каждый resp.read() внутри цикла ниже). При скачивании файла
    # в 700+ МБ по мобильной сети 20с было слишком мало — любая короткая
    # заминка (переключение сети, троттлинг на стороне GitHub LFS, приложение
    # на секунду ушло в фон) роняла ВЕСЬ запрос с "The read operation timed
    # out", даже если 99% файла уже успело скачаться. Значение подняли и
    # вынесли в переменную окружения, чтобы можно было потюнить без правки кода.
    SOCKET_TIMEOUT = int(os.getenv("MODEL_DOWNLOAD_TIMEOUT", "60"))
    # Сколько раз пробуем ДОКАЧАТЬ (Range-запросом с того места, где
    # оборвалось) при транзиентных сетевых ошибках, прежде чем сдаться и
    # показать ошибку пользователю. Каждый ретрай не начинает файл заново —
    # только досасывает недостающий хвост.
    MAX_RETRIES = int(os.getenv("MODEL_DOWNLOAD_RETRIES", "5"))
    try:
        logger.info(
            f"[scam-check] downloading on-device model {model_id or _current_ondevice_model_id()} (one-time, ~500MB+)…")
        headers = {"User-Agent": "Mozilla/5.0"}
        hf_token = (_get_scam_check_settings().get("hfToken") or "").strip()
        if hf_token:
            headers["Authorization"] = f"Bearer {hf_token}"

        total = 0
        attempt = 0
        while True:
            downloaded_so_far = os.path.getsize(
                tmp_path) if os.path.exists(tmp_path) else 0
            req_headers = dict(headers)
            resume = downloaded_so_far > 0
            if resume:
                # Докачка: просим сервер прислать только хвост файла.
                req_headers["Range"] = f"bytes={downloaded_so_far}-"
            req = urllib.request.Request(download_url, headers=req_headers)
            try:
                with urllib.request.urlopen(req, timeout=SOCKET_TIMEOUT) as resp:
                    if resume and resp.status != 206:
                        # Сервер не поддержал Range (отдал 200 и весь файл
                        # заново) — не смешиваем старый хвост с новым
                        # ответом с нуля, начинаем .part-файл заново.
                        logger.warning(
                            "[scam-check] server ignored Range request "
                            f"(status={resp.status}), restarting from scratch")
                        downloaded_so_far = 0
                        mode = "wb"
                    else:
                        mode = "ab" if resume else "wb"

                    content_length = resp.getheader("Content-Length")
                    if resume and resp.status == 206:
                        content_range = resp.getheader("Content-Range")
                        # Content-Range: bytes start-end/total
                        if content_range and "/" in content_range:
                            total = int(content_range.rsplit("/", 1)[-1])
                        elif content_length:
                            total = downloaded_so_far + int(content_length)
                    elif content_length:
                        total = int(content_length)
                    _model_download_state["totalBytes"] = total

                    downloaded = downloaded_so_far
                    _model_download_state["downloadedBytes"] = downloaded
                    with open(tmp_path, mode) as f:
                        while True:
                            chunk = resp.read(1024 * 1024)
                            if not chunk:
                                break
                            f.write(chunk)
                            downloaded += len(chunk)
                            _model_download_state["downloadedBytes"] = downloaded
                break  # успешно дочитали до конца тела ответа
            except (socket.timeout, TimeoutError, ConnectionError,
                    urllib.error.URLError) as transient_err:
                attempt += 1
                partial = os.path.getsize(
                    tmp_path) if os.path.exists(tmp_path) else 0
                if attempt > MAX_RETRIES:
                    msg = (f"скачивание прервалось ({transient_err}) и не "
                           f"восстановилось после {MAX_RETRIES} попыток "
                           f"докачки (скачано {partial} из {total or '?'} байт) "
                           f"— проверьте соединение и попробуйте позже")
                    logger.warning(
                        f"[scam-check] model download failed: {msg}")
                    _model_download_state["error"] = msg
                    return False
                logger.warning(
                    f"[scam-check] transient network error on attempt "
                    f"{attempt}/{MAX_RETRIES} ({transient_err}), "
                    f"resuming from byte {partial}…")
                # экспоненциальная пауза перед докачкой
                time.sleep(min(2 ** attempt, 30))
                continue

        downloaded = os.path.getsize(
            tmp_path) if os.path.exists(tmp_path) else 0
        # Если сервер прислал Content-Length и мы скачали меньше — соединение
        # оборвалось на середине. Раньше это тихо принималось как "успех",
        # что и оставляло битый .task-файл (та самая "Unable to open zip
        # archive"). Теперь не принимаем неполный файл вообще.
        if total and downloaded < total:
            os.remove(tmp_path)
            msg = (f"скачивание оборвалось: получено {downloaded} из {total} байт "
                   f"— проверьте соединение и попробуйте ещё раз")
            logger.warning(f"[scam-check] model download failed: {msg}")
            _model_download_state["error"] = msg
            return False
        # HuggingFace на gated-репозиториях без валидного токена иногда
        # отдаёт 200 OK с HTML-страницей ("примите лицензию" / логин) вместо
        # самого файла — HTTPError тогда не срабатывает, а файл на диске
        # получается битым. .task-файл ОБЯЗАН быть zip-бандлом: это
        # подтверждено на практике реальной ошибкой нативного движка
        # MediaPipe при попытке скачать сырой .tflite вместо .task —
        #   LlmTaskRunner.nativeCreateEngine -> model_asset_bundle_resources.cc
        #   -> zip_utils.cc: "Unable to open zip archive"
        # То есть ModelAssetBundleResources в этой сборке ВСЕГДА грузит
        # .task через zip-loader, даже для однокомпонентных текстовых
        # моделей — общие доки про "some .task files are raw TFLite
        # flatbuffers" здесь не применимы. Раньше была ошибочная попытка
        # разрешить и сырой TFLite (сигнатура "TFL3") — откатываем: движок
        # такой файл всё равно не примет, так что лучше отбраковать его
        # сразу на скачивании с понятным сообщением, чем ловить
        # "Unable to open zip archive" уже при инициализации модели.
        if not zipfile.is_zipfile(tmp_path):
            # ЖУК/DEBUG: is_zipfile() глотает реальную причину и просто
            # возвращает False. Раньше диагностику писали только в
            # logger/print — но, как оказалось, отдельная "debug-консоль"
            # приложения их не показывает (свой канал логов, не связанный с
            # logging/stderr). Поэтому теперь весь разбор полётов кладём
            # ПРЯМО в текст ошибки, которую приложение и так показывает
            # пользователю — так его видно гарантированно, независимо от
            # того, куда там долетают логи.
            try:
                actual_size = os.path.getsize(tmp_path)
            except OSError as size_err:
                actual_size = f"<не удалось узнать: {size_err}>"
            try:
                with open(tmp_path, "rb") as _f:
                    head = _f.read(64)
            except OSError as read_err:
                head = b""
            try:
                zipfile.ZipFile(tmp_path)
            except Exception as zip_err:
                real_zip_error = f"{type(zip_err).__name__}: {zip_err}"
            else:
                real_zip_error = "ZipFile открылся без ошибки, но is_zipfile сказал False"
            head_hex = head[:32].hex()
            # Если первые байты похожи на текст (html/json/git-lfs pointer) —
            # покажем их как читаемую строку, а не только hex.
            try:
                head_text = head[:120].decode("utf-8", errors="replace")
            except Exception:
                head_text = ""
            debug_info = (
                f"[дебаг] размер={actual_size} байт, ожидалось(Content-Length)={total}; "
                f"первые байты(hex)={head_hex}; "
                f"как текст=\"{head_text}\"; "
                f"ошибка zip={real_zip_error}"
            )
            logger.warning(f"[scam-check][debug] {debug_info}")
            print(f"[scam-check][debug] {debug_info}", file=sys.stderr)
            # и в stdout — на случай если консоль слушает именно его
            print(f"[scam-check][debug] {debug_info}")
            os.remove(tmp_path)
            if head[4:8] == b"TFL3":
                # Это не заглушка/ошибка сети: размер и сигнатура валидны,
                # но это СЫРОЙ .tflite flatbuffer, а не собранный zip-бандл
                # .task, который требует нативный движок MediaPipe
                # (LlmTaskRunner -> model_asset_bundle_resources.cc ждёт
                # именно zip, см. "Unable to open zip archive"). Источник
                # (репозиторий-зеркало) раздаёт не тот файл под этим именем.
                msg = ("скачанный файл — сырой TFLite flatbuffer (сигнатура TFL3), "
                       "а не собранный .task zip-бандл, который требует движок "
                       "MediaPipe. Похоже, в источнике (репозитории-зеркале) под "
                       "этим именем лежит не тот файл — нужно перезалить "
                       "настоящий .task-бандл. " + debug_info)
            else:
                msg = ("скачанный файл не является валидной моделью (не zip) — "
                       "вероятно, сервер вернул HTML/страницу-заглушку вместо файла "
                       "(gated-репозиторий без токена, исчерпанная квота, неверное имя "
                       "файла и т.п.). " + debug_info)
            logger.warning(f"[scam-check] model download failed: {msg}")
            _model_download_state["error"] = msg
            return False
        os.replace(tmp_path, model_file)
        logger.info("[scam-check] model downloaded successfully")
        _model_download_state["ready"] = True
        return True
    except urllib.error.HTTPError as e:
        if e.code == 401 or e.code == 403:
            msg = ("нет доступа к модели (401/403) — модель Gemma на HuggingFace "
                   "требует принять лицензию и указать личный токен в настройках")
        else:
            msg = f"HTTP {e.code}: {e.reason}"
        logger.warning(f"[scam-check] model download failed: {msg}")
        _model_download_state["error"] = msg
        return False
    except Exception as e:
        logger.warning(f"[scam-check] model download failed: {e}")
        _model_download_state["error"] = str(e)
        return False
    finally:
        # Не оставляем недокачанный/битый .part валяться на диске в ЛЮБОМ
        # случае провала — именно эти висящие остатки раздувают занятое
        # приложением место на телефоне.
        if os.path.exists(tmp_path) and not os.path.exists(model_file):
            try:
                os.remove(tmp_path)
            except Exception:
                pass
        _model_download_state["downloading"] = False


def delete_gemma_model(model_id=None):
    """Удаляет скачанную модель с диска (кнопка 'Удалить модель' в
    настройках, а также при смене выбранной модели) — освобождает место.
    Заодно сбрасывает уже проинициализированный движок в памяти, чтобы
    следующий запрос на скам-проверку не пытался юзать закрытый файл."""
    global _llm_engine, _llm_init_error, _llm_init_failed_for_mtime
    with _llm_engine_lock:
        _llm_engine = None
        _llm_init_error = None
        _llm_init_failed_for_mtime = None
    removed = False
    model_file = _model_file_path(model_id)
    for path in (model_file, model_file + ".part"):
        if os.path.exists(path):
            try:
                os.remove(path)
                removed = True
            except Exception as e:
                logger.warning(f"[scam-check] failed to delete {path}: {e}")
    _model_download_state.update({
        "ready": False, "downloading": False, "error": None,
        "downloadedBytes": 0, "totalBytes": 0,
    })
    return removed


_llm_init_error = None
_llm_init_failed_for_mtime = None


def get_on_device_llm():
    """Ленивая инициализация on-device движка. Возвращает None (без
    исключений), если приложение не на Android, зависимость tasks-genai не
    подключена в Gradle, модель ещё не скачана, или инициализация упала —
    вызывающий код тогда сам решает, использовать ли fallback на внешний
    сервер. Причина последнего провала сохраняется в _llm_init_error, чтобы
    её можно было вернуть в API-ответе (см. _run_scam_check), а не только
    смотреть в adb logcat.

    ВАЖНО: неудачная попытка инициализации кэшируется по mtime файла модели
    (_llm_init_failed_for_mtime). Нативный createFromOptions() — тяжёлый
    C++/JNI-вызов; если модель битая, он ВСЕГДА падает с той же ошибкой, а
    повторять его на КАЖДОЕ проверяемое сообщение (например, во время
    scan-all по 9+ сообщениям) — не просто медленно, а рискует уронить весь
    процесс нативным крашем, а не аккуратным Python-исключением. Поэтому
    после одного провала для конкретного файла модели больше не пытаемся,
    пока файл не поменяется (удаление + повторное скачивание меняет mtime)."""
    global _llm_engine, _llm_init_error, _llm_init_failed_for_mtime
    if _llm_engine is not None:
        return _llm_engine
    if _android_context is None:
        return None
    with _llm_engine_lock:
        if _llm_engine is not None:
            return _llm_engine
        try:
            from com.google.mediapipe.tasks.genai.llminference import LlmInference
        except Exception as e:
            _llm_init_error = f"MediaPipe import failed: {e}"
            logger.info(
                f"[scam-check] MediaPipe недоступен (не Android-сборка?): {e}")
            return None
        if not os.path.exists(_model_file_path()):
            return None
        try:
            model_mtime = os.path.getmtime(_model_file_path())
        except OSError:
            model_mtime = None
        if _llm_init_failed_for_mtime is not None and _llm_init_failed_for_mtime == model_mtime:
            # Уже пробовали именно этот файл модели и он не завёлся —
            # не повторяем тяжёлый нативный вызов зря.
            return None
        try:
            options = LlmInference.LlmInferenceOptions.builder() \
                .setModelPath(_model_file_path()) \
                .setMaxTokens(512) \
                .build()
            _llm_engine = LlmInference.createFromOptions(
                _android_context, options)
            _llm_init_error = None
            _llm_init_failed_for_mtime = None
            logger.info("[scam-check] on-device LLM initialized")
        except Exception as e:
            _llm_init_error = str(e)
            _llm_init_failed_for_mtime = model_mtime
            logger.warning(f"[scam-check] failed to init on-device model: {e}")
            _llm_engine = None
        return _llm_engine


def _parse_scam_verdict_text(content: str):
    """Общий разбор ответа модели (и on-device, и внешней) — модели любят
    оборачивать JSON в ```json ... ```, снимаем обёртку и парсим."""
    cleaned = re.sub(r"^```(?:json)?|```$", "", content.strip(),
                     flags=re.MULTILINE).strip()
    verdict = json.loads(cleaned)
    confidence = verdict.get("confidence")
    if isinstance(confidence, str):
        # Модели иногда пишут confidence строкой ("90" или "90%") вместо
        # числа — приводим к int, чтобы фронт не получал мусор.
        m = re.search(r"-?\d+", confidence)
        confidence = int(m.group()) if m else None
    if isinstance(confidence, (int, float)):
        # Маленькие on-device модели иногда игнорируют рамки 0..100 из
        # промпта и пишут что попало (видели 356, -378 и т.п.) — сами
        # зажимаем диапазон, чтобы фронт не показывал абсурдные проценты.
        confidence = max(0, min(100, int(confidence)))
    return {
        "is_scam": bool(verdict.get("is_scam", False)),
        "confidence": confidence,
        "reason": verdict.get("reason", ""),
    }


TIMEOUT = int(os.getenv("SOCKET_TIMEOUT", "15"))
# Сколько ждём подключения к серверу MAX, прежде чем считать, что интернета
# нет, и сообщить об этом клиенту, а не зависать навсегда (см. connect() и
# relay() ниже — раньше socket.create_connection() не имел таймаута вовсе).
CONNECT_TIMEOUT = int(os.getenv("CONNECT_TIMEOUT", "7"))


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


def ensure_lottie_cached():
    """Если lottie.min.js ещё не скачан — качает его один раз и сохраняет на
    диск рядом с session.json. Если файл уже есть — ничего не делает (и сеть
    не трогает). Вызывается в фоновом потоке при старте, плюс лениво из
    роута /lottie.min.js на случай, если фонового скачивания не хватило."""
    if os.path.exists(LOTTIE_CACHE_FILE):
        return True
    try:
        req = urllib.request.Request(
            LOTTIE_DOWNLOAD_URL, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = resp.read()
        tmp_path = LOTTIE_CACHE_FILE + ".tmp"
        with open(tmp_path, "wb") as f:
            f.write(data)
        os.replace(tmp_path, LOTTIE_CACHE_FILE)
        logger.info(
            f"[lottie] Скачан и сохранён в {LOTTIE_CACHE_FILE} ({len(data)} байт)")
        return True
    except Exception as e:
        logger.warning(f"[lottie] Не удалось скачать (нет сети?): {e}")
        return False


def _ensure_lottie_cached_background():
    threading.Thread(target=ensure_lottie_cached, daemon=True).start()


# Пытаемся скачать сразу при старте (сервер стартует не дожидаясь этого —
# поток фоновый), чтобы к моменту, когда фронтенд запросит /lottie.min.js,
# файл уже с высокой вероятностью был на диске.
_ensure_lottie_cached_background()


# --- Каталог устройств (скачивается из интернета, не хардкодится) ---
# Официальный CSV Google Play с полным списком Play-сертифицированных
# устройств (колонки: Retail Branding, Marketing Name, Device, Model).
# Экран/архитектура/версия Android в этом файле не публикуются — Google
# отдаёт только названия устройств, поэтому для полей userAgent, которых в
# CSV нет, используются разумные типовые значения (см. _GENERIC_SCREEN_POOL).
_GENERIC_SCREEN_POOL = [
    "xhdpi 400dpi 1080x2400",
    "xxhdpi 440dpi 1080x2340",
    "xxhdpi 460dpi 1200x2670",
    "xxxhdpi 480dpi 1440x3120",
]


def _parse_device_catalog_csv(raw_bytes: bytes) -> list:
    """Парсит официальный CSV Google Play в список маркетинговых названий
    устройств. Файл отдаётся в UTF-16 с BOM; на случай изменения формата
    Google — пробуем несколько кодировок по очереди."""
    text = None
    for enc in ("utf-16", "utf-8-sig", "utf-8", "cp1251"):
        try:
            text = raw_bytes.decode(enc)
            break
        except (UnicodeDecodeError, UnicodeError):
            continue
    if text is None:
        raise ValueError("Не удалось определить кодировку CSV")

    reader = csv.reader(io.StringIO(text))
    rows = list(reader)
    if not rows:
        return []

    header = [h.strip().lower() for h in rows[0]]
    try:
        brand_idx = header.index("retail branding")
    except ValueError:
        brand_idx = 0
    try:
        name_idx = header.index("marketing name")
    except ValueError:
        name_idx = 1

    seen = set()
    names = []
    for row in rows[1:]:
        if len(row) <= max(brand_idx, name_idx):
            continue
        brand = row[brand_idx].strip()
        marketing = row[name_idx].strip()
        if not marketing:
            continue
        full_name = marketing if marketing.lower().startswith(
            brand.lower()) else f"{brand} {marketing}".strip()
        full_name = " ".join(full_name.split())  # схлопнуть повторные пробелы
        if full_name and full_name not in seen:
            seen.add(full_name)
            names.append(full_name)
    return names


def _parse_device_catalog_html(raw_bytes: bytes) -> list:
    """Запасной парсер: та же таблица устройств, но со страницы
    supported_devices.html вместо .csv (используется только если CSV не
    скачался). Страница — простая HTML-таблица без JS, поэтому регулярки
    по <tr>/<td> достаточно, без тяжёлых HTML-парсеров."""
    text = None
    for enc in ("utf-8", "utf-8-sig", "cp1251"):
        try:
            text = raw_bytes.decode(enc)
            break
        except (UnicodeDecodeError, UnicodeError):
            continue
    if text is None:
        raise ValueError("Не удалось определить кодировку HTML")

    def _strip_tags(cell: str) -> str:
        return html.unescape(re.sub(r"<[^>]+>", "", cell)).strip()

    rows = re.findall(r"<tr>(.*?)</tr>", text, re.S)
    seen = set()
    names = []
    header_skipped = False
    for row in rows:
        cells = [_strip_tags(c) for c in re.findall(
            r"<t[dh][^>]*>(.*?)</t[dh]>", row, re.S)]
        if not header_skipped:
            header_skipped = True
            if cells[:2] == ["Retail Branding", "Marketing Name"]:
                continue  # это была строка заголовка — пропускаем
        if len(cells) < 2:
            continue
        brand, marketing = cells[0], cells[1]
        if not marketing:
            continue
        full_name = marketing if marketing.lower().startswith(
            brand.lower()) else f"{brand} {marketing}".strip()
        full_name = " ".join(full_name.split())
        if full_name and full_name not in seen:
            seen.add(full_name)
            names.append(full_name)
    return names


def ensure_device_catalog_cached(force: bool = False) -> bool:
    """Качает официальный список устройств Google Play и кэширует его на
    диск в виде JSON (список названий + время скачивания). Если кэш уже
    есть и свежий (моложе DEVICE_CATALOG_REFRESH_HOURS) — сеть не трогаем,
    если force=True — качаем принудительно (см. /api/device-catalog/refresh).
    Основной источник — CSV; если он недоступен, пробуем HTML-страницу с
    той же таблицей (см. DEVICE_CATALOG_HTML_FALLBACK_URL)."""
    if not force and os.path.exists(DEVICE_CATALOG_FILE):
        try:
            with open(DEVICE_CATALOG_FILE, "r", encoding="utf-8") as f:
                cached = json.load(f)
            age_hours = (time.time() - cached.get("fetched_at", 0)) / 3600
            if age_hours < DEVICE_CATALOG_REFRESH_HOURS and cached.get("devices"):
                return True
        except Exception:
            pass  # кэш повреждён — перекачаем ниже

    names = None
    source = None
    try:
        req = urllib.request.Request(
            DEVICE_CATALOG_URL, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read()
        names = _parse_device_catalog_csv(raw)
        source = "csv"
    except Exception as e:
        logger.warning(
            f"[device-catalog] CSV не скачался, пробуем HTML-фолбэк: {e}")
        try:
            req = urllib.request.Request(
                DEVICE_CATALOG_HTML_FALLBACK_URL, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
            names = _parse_device_catalog_html(raw)
            source = "html"
        except Exception as e2:
            logger.warning(
                f"[device-catalog] HTML-фолбэк тоже не скачался: {e2}")
            return False

    if not names:
        logger.warning(
            "[device-catalog] Пустой список устройств после парсинга")
        return False

    payload = {"fetched_at": time.time(), "devices": names, "source": source}
    tmp_path = DEVICE_CATALOG_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp_path, DEVICE_CATALOG_FILE)
    logger.info(
        f"[device-catalog] Скачано {len(names)} устройств ({source}), сохранено в {DEVICE_CATALOG_FILE}")
    return True


def load_device_catalog() -> list:
    """Читает закэшированный список названий устройств с диска. Если файла
    ещё нет (сеть при старте была недоступна) — возвращает []."""
    if not os.path.exists(DEVICE_CATALOG_FILE):
        return []
    try:
        with open(DEVICE_CATALOG_FILE, "r", encoding="utf-8") as f:
            return json.load(f).get("devices", [])
    except Exception as e:
        logger.warning(f"[device-catalog] failed to load cache: {e}")
        return []


def _ensure_device_catalog_cached_background():
    threading.Thread(target=ensure_device_catalog_cached, daemon=True).start()


# Как и с lottie — качаем сразу при старте в фоновом потоке, не блокируя
# запуск сервера. Раз в неделю кэш будет обновляться сам при следующем
# обращении к /api/device-catalog.
_ensure_device_catalog_cached_background()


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


def get_or_create_device_id() -> str:
    sess = load_session()
    if "deviceId" not in sess:
        sess["deviceId"] = str(uuid.uuid4())
        save_session(sess)
    return sess["deviceId"]


def regenerate_device_id() -> str:
    """Полная пересборка ID устройства — сервер MAX увидит это как новое
    устройство (может потребовать заново пройти авторизацию/код)."""
    sess = load_session()
    sess["deviceId"] = str(uuid.uuid4())
    save_session(sess)
    return sess["deviceId"]


# Пресеты профилей устройства для handshake (userAgent). Ключ — id, значение —
# сами поля userAgent, кроме appVersion (она всегда берётся отдельно, через
# get_latest_app_version()).
DEVICE_PROFILES = {
    "samsung_s24_ultra": {
        "label": "Samsung Galaxy S24 Ultra / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Samsung Galaxy S24 Ultra", "screen": "xxxhdpi 480dpi 1440x3120",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "samsung_s24": {
        "label": "Samsung Galaxy S24 / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Samsung Galaxy S24", "screen": "xxhdpi 480dpi 1080x2340",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "samsung_s23": {
        "label": "Samsung Galaxy S23 / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Samsung Galaxy S23", "screen": "xxhdpi 480dpi 1080x2340",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "samsung_a55": {
        "label": "Samsung Galaxy A55 / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Samsung Galaxy A55", "screen": "xhdpi 420dpi 1080x2340",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "pixel_9_pro": {
        "label": "Google Pixel 9 Pro / Android 15",
        "deviceType": "ANDROID", "osVersion": "Android 15",
        "deviceName": "Google Pixel 9 Pro", "screen": "xxxhdpi 495dpi 1280x2856",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "pixel_9": {
        "label": "Google Pixel 9 / Android 15",
        "deviceType": "ANDROID", "osVersion": "Android 15",
        "deviceName": "Google Pixel 9", "screen": "xxhdpi 422dpi 1080x2424",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "pixel_8": {
        "label": "Google Pixel 8 / Android 15",
        "deviceType": "ANDROID", "osVersion": "Android 15",
        "deviceName": "Google Pixel 8", "screen": "xxhdpi 420dpi 1080x2400",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "pixel_7": {
        "label": "Google Pixel 7 / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Google Pixel 7", "screen": "xxhdpi 416dpi 1080x2400",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "xiaomi_14": {
        "label": "Xiaomi 14 / Android 14 (HyperOS)",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Xiaomi 14", "screen": "xxxhdpi 480dpi 1200x2670",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "redmi_note_14": {
        "label": "Xiaomi Redmi Note 14 / Android 14 (HyperOS)",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Xiaomi Redmi Note 14", "screen": "xhdpi 395dpi 1080x2400",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "poco_x6": {
        "label": "Poco X6 Pro / Android 14 (HyperOS)",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Poco X6 Pro", "screen": "xhdpi 440dpi 1220x2712",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "oneplus_13": {
        "label": "OnePlus 13 / Android 15",
        "deviceType": "ANDROID", "osVersion": "Android 15",
        "deviceName": "OnePlus 13", "screen": "xxxhdpi 510dpi 1440x3168",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "oneplus_nord_5": {
        "label": "OnePlus Nord 5 / Android 15",
        "deviceType": "ANDROID", "osVersion": "Android 15",
        "deviceName": "OnePlus Nord 5", "screen": "xhdpi 450dpi 1272x2800",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "honor_magic6": {
        "label": "Honor Magic6 / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Honor Magic6", "screen": "xxhdpi 460dpi 1200x2670",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "huawei_p60": {
        "label": "Huawei P60 / Android 12",
        "deviceType": "ANDROID", "osVersion": "Android 12",
        "deviceName": "Huawei P60", "screen": "xxhdpi 460dpi 1220x2700",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "oppo_reno12": {
        "label": "Oppo Reno 12 / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Oppo Reno 12", "screen": "xhdpi 403dpi 1080x2412",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "vivo_x100": {
        "label": "Vivo X100 / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Vivo X100", "screen": "xxhdpi 450dpi 1260x2800",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "realme_12_pro": {
        "label": "realme 12 Pro / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "realme 12 Pro", "screen": "xhdpi 401dpi 1080x2412",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "motorola_edge50": {
        "label": "Motorola Edge 50 / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Motorola Edge 50", "screen": "xhdpi 402dpi 1220x2712",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "nothing_phone_2a": {
        "label": "Nothing Phone (2a) / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Nothing Phone (2a)", "screen": "xhdpi 394dpi 1080x2412",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "sony_xperia_1_vi": {
        "label": "Sony Xperia 1 VI / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Sony Xperia 1 VI", "screen": "xxhdpi 460dpi 1080x2340",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
    "asus_zenfone_11": {
        "label": "Asus Zenfone 11 Ultra / Android 14",
        "deviceType": "ANDROID", "osVersion": "Android 14",
        "deviceName": "Asus Zenfone 11 Ultra", "screen": "xhdpi 395dpi 1080x2400",
        "arch": "arm64-v8a", "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
    },
}
DEFAULT_DEVICE_PROFILE = "samsung_s23"


def get_device_profile_id() -> str:
    sess = load_session()
    pid = sess.get("deviceProfile", DEFAULT_DEVICE_PROFILE)
    if pid == "custom" and sess.get("customDeviceName"):
        return "custom"
    return pid if pid in DEVICE_PROFILES else DEFAULT_DEVICE_PROFILE


def set_device_profile_id(profile_id: str) -> bool:
    if profile_id not in DEVICE_PROFILES:
        return False
    sess = load_session()
    sess["deviceProfile"] = profile_id
    sess.pop("customDeviceName", None)
    save_session(sess)
    return True


def set_custom_device_name(device_name: str) -> bool:
    """Выбор устройства из полного каталога Google Play (не из нашего
    небольшого списка проверенных пресетов). Экран/архитектура/версия ОС
    для таких устройств не известны Google публично, поэтому берутся
    типовые значения из _GENERIC_SCREEN_POOL — сам сервер MAX ориентируется
    в первую очередь на deviceName, а не на точный dpi/разрешение."""
    device_name = (device_name or "").strip()
    if not device_name:
        return False
    sess = load_session()
    sess["deviceProfile"] = "custom"
    sess["customDeviceName"] = device_name
    save_session(sess)
    return True


def get_active_profile() -> dict:
    """Возвращает полный профиль (deviceType/osVersion/deviceName/screen/
    arch/buildNumber) для текущего выбора — либо один из проверенных
    пресетов DEVICE_PROFILES, либо кастомное устройство из каталога Google
    Play с типовыми значениями остальных полей."""
    sess = load_session()
    pid = sess.get("deviceProfile", DEFAULT_DEVICE_PROFILE)
    if pid == "custom" and sess.get("customDeviceName"):
        name = sess["customDeviceName"]
        screen = _GENERIC_SCREEN_POOL[hash(name) % len(_GENERIC_SCREEN_POOL)]
        return {
            "deviceType": "ANDROID",
            "osVersion": "Android 14",
            "deviceName": name,
            "screen": screen,
            "arch": "arm64-v8a",
            "buildNumber": int(os.getenv("MAX_BUILD_NUMBER", "6779")),
        }
    if pid not in DEVICE_PROFILES:
        pid = DEFAULT_DEVICE_PROFILE
    return DEVICE_PROFILES[pid]


def save_auth_token(token: str):
    sess = load_session()
    sess["authToken"] = token
    sess["authTime"] = int(time.time())
    save_session(sess)
    logger.info(f"[session] Auth token saved: {token[:20]}...")


def get_saved_auth_token():
    token = load_session().get("authToken")
    if token:
        logger.info(f"[session] Using saved auth token: {token[:20]}...")
    return token


# ============================================================
# Push-токен FCM (формат подтверждён Komet: backend/modules/account/
# privacy_module.dart registerPushToken) — регистрируем на сервере MAX,
# ДАЛЬШЕ пуш шлёт сам сервер через свой же Firebase-проект. Никакого
# собственного relay/foreground-service для этого не нужно.
# ============================================================
def save_fcm_token(token: str):
    sess = load_session()
    sess["fcmToken"] = token
    save_session(sess)
    logger.info(f"[push] FCM-токен сохранён: {token[:20]}...")


def get_saved_fcm_token():
    return load_session().get("fcmToken")


_active_client_for_push = {"client": None}


def register_fcm_push_token(client: "MaxClient"):
    token = get_saved_fcm_token()
    if not token:
        return
    try:
        client.send(22, {"pushToken": token, "pushOptions": 0})
        logger.info("[push] Отправлена регистрация FCM-токена (opcode 22)")
    except Exception as e:
        logger.warning(f"[push] Не удалось отправить регистрацию FCM-токена: {e}")


def clear_auth_token():
    """Удаляет токен при ошибке авторизации"""
    sess = load_session()
    sess.pop("authToken", None)
    sess.pop("authTime", None)
    save_session(sess)
    logger.info("[session] Auth token cleared")


_AUTH_WEAK = []   # времена «мягких» признаков отказа авторизации (только по тексту ошибки)


def auth_failure_is_final(payload) -> bool:
    """Ответ-ошибка на op 19: токен действительно негоден?
    Надёжный признак — message == FAIL_LOGIN_TOKEN / FAIL_WRONG_PASSWORD (так делает Komet): токен стираем сразу.
    Одного лишь текста про авторизацию («авторизируйтесь», «вход» …) мало: так отвечает и только что переподключённая, ещё не вошедшая
    сессия (гонка при обрыве связи, лавина параллельных сессий) — раньше из-за этого терялся токен и пользователя «выкидывало».
    По тексту токен стираем только на 2-й раз подряд (с интервалом от 2 с, в пределах 5 минут): настоящий отказ повторяется на каждой попытке."""
    p = payload if isinstance(payload, dict) else {}
    if p.get("message") in ("FAIL_LOGIN_TOKEN", "FAIL_WRONG_PASSWORD"):
        return True
    text = str(p.get("localizedMessage") or "").lower()
    if any(word in text for word in ["авториз", "authoriz", "login", "вход"]):
        now = time.time()
        _AUTH_WEAK[:] = [t for t in _AUTH_WEAK if now - t < 300]
        if not _AUTH_WEAK or now - _AUTH_WEAK[-1] >= 2:
            _AUTH_WEAK.append(now)
        logger.warning(f"[session] op 19: похоже на отказ авторизации (признак {len(_AUTH_WEAK)} из 2) — токен пока не трогаю")
        return len(_AUTH_WEAK) >= 2
    return False


# --- Версия приложения ---
# ПРЕЖДЕ это динамически скрейпилось с uptodown, чтобы всегда слать "самую
# свежую" версию MAX в хендшейке. Это и было причиной, по которой код из
# SMS переставал приходить: appVersion в userAgent хендшейка обязан совпадать
# с ровно той сборкой, для которой посчитаны зашитые SIG/DEX/SO-дайджесты
# в _compute_auth_mode (см. комментарий у FALLBACK_APP_VERSION выше) — а
# "последняя версия с uptodown" со временем убегает вперёд от этих
# дайджестов. Сервер в ответ на START_AUTH формально отвечал успехом
# (валидный токен), но само СМС с кодом не отправлял, детектируя
# рассинхронизированный/поддельный fingerprint. Поэтому больше НЕ тянем
# версию динамически — всегда отдаём запиненную FALLBACK_APP_VERSION, как
# и делает сам Komet (SpoofingService.hardcodedAppVersion).
def get_latest_app_version() -> str:
    return FALLBACK_APP_VERSION


# --- Декодирование ---
def _decode_bytes_deep(obj):
    if isinstance(obj, bytes):
        for enc in ("utf-8", "cp1251", "koi8-r", "iso-8859-5"):
            try:
                return obj.decode(enc)
            except UnicodeDecodeError:
                continue
        return obj.hex()
    if isinstance(obj, dict):
        return {_decode_bytes_deep(k): _decode_bytes_deep(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_decode_bytes_deep(v) for v in obj]
    return obj


_JS_SAFE_INT = 2 ** 53 - 1


def stringify_big_ints(obj):
    if isinstance(obj, bool):
        return obj
    if isinstance(obj, int) and abs(obj) > _JS_SAFE_INT:
        return str(obj)
    if isinstance(obj, bytes):
        # msgpack "bin" (например, поле 'wave' у голосовых — waveform в виде
        # сырых байт) распаковывается в Python как bytes — а json.dumps их
        # не умеет сериализовать вообще, бросает TypeError. Раньше это молча
        # ронял бы отправку ВСЕГО пакета на фронт при первом попадании
        # такого поля. Отдаём список чисел 0-255 — фронту этого достаточно
        # для рисования амплитуды волны.
        return list(obj)
    if isinstance(obj, dict):
        return {k: stringify_big_ints(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [stringify_big_ints(v) for v in obj]
    return obj


def numify_big_int_strings(obj):
    if isinstance(obj, str) and re.fullmatch(r"-?\d+", obj) and abs(int(obj)) > _JS_SAFE_INT:
        return int(obj)
    if isinstance(obj, dict):
        return {k: numify_big_int_strings(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [numify_big_int_strings(v) for v in obj]
    return obj


# --- LZ4 ---
def _lz4_decompress_block(data: bytes) -> bytes:
    try:
        return lz4.block.decompress(data, uncompressed_size=2 * 1024 * 1024)
    except Exception:
        return lz4.block.decompress(data)


# --- Клиент MAX ---
class MaxClient:
    def __init__(self):
        self.sock = None
        self.seq = 0
        self.buf = b""
        self._connected = False
        self._lock = threading.Lock()
        self._waiters = {}  # seq -> (Event, box, opcode): ответы, которые ждёт сам bridge (не фронт)

    def send_wait(self, opcode: int, payload: dict, timeout: float = 10.0):
        """Отправить запрос по ЭТОЙ ЖЕ сессии и дождаться ответа (его принимает recv_loop).
        Не открывает вторую сессию MAX с тем же токеном — раньше fetch_once() из /api/file-url
        именно так сбрасывал рабочую relay-сессию («вылетает сессия», «Must be ONLINE session»)."""
        ev = threading.Event()
        box = {}
        with self._lock:
            pkt = self.pack(opcode, payload)
            seq = self.seq
            self._waiters[seq] = (ev, box, opcode)
            self.sock.sendall(pkt)
        if not ev.wait(timeout):
            self._waiters.pop(seq, None)
            return None
        return box.get("p")

    def pack(self, opcode: int, payload: dict) -> bytes:
        self.seq = (self.seq + 1) % 256
        body = msgpack.packb(payload, use_bin_type=True)
        header = struct.pack(">BHBHI", 10, 0, self.seq, opcode, len(body))
        return header + body

    def send(self, opcode: int, payload: dict):
        # seq увеличивается в pack(); раньше это шло ВНЕ лока, а relay читал client.seq
        # уже после send — при параллельной отправке (ping/push) в _seqAck мог уйти
        # чужой seq, и фронт ждал ответ с неверным seq до таймаута.
        with self._lock:
            pkt = self.pack(opcode, payload)
            seq = self.seq
            self.sock.sendall(pkt)
        logger.debug(f"Sent: opcode={opcode}, seq={seq}")
        return seq

    def _recv_exact_more(self):
        chunk = self.sock.recv(65536)
        if not chunk:
            raise ConnectionError("Connection closed")
        self.buf += chunk

    def recv_packet(self) -> dict:
        while len(self.buf) < 10:
            self._recv_exact_more()

        ver, cmd, seq, opcode, packed_len = struct.unpack(
            ">BHBHI", self.buf[:10])
        comp_flag = packed_len >> 24
        payload_len = packed_len & 0x00FFFFFF

        while len(self.buf) < 10 + payload_len:
            self._recv_exact_more()

        payload_bytes = self.buf[10:10 + payload_len]
        self.buf = self.buf[10 + payload_len:]

        payload = None
        if payload_bytes:
            try:
                data_to_parse = payload_bytes
                if comp_flag:
                    data_to_parse = _lz4_decompress_block(payload_bytes)
                parsed = msgpack.unpackb(
                    data_to_parse, raw=True, strict_map_key=False)
                payload = _decode_bytes_deep(parsed)
            except Exception as e:
                logger.debug(f"Unpack failed: {e}")
                payload = {"raw": payload_bytes.hex()}

        return {"ver": ver, "cmd": cmd, "seq": seq, "opcode": opcode, "payload": payload}

    def connect(self, existing_token: str = None):
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        raw = socket.create_connection((HOST, PORT), timeout=CONNECT_TIMEOUT)
        self.sock = ctx.wrap_socket(raw, server_hostname=HOST)
        self.sock.settimeout(TIMEOUT)
        self._connected = True
        self._send_handshake(existing_token)

    def _send_handshake(self, existing_token: str = None):
        profile = get_active_profile()
        payload = {
            "mt_instanceid": str(uuid.uuid4()),
            "clientSessionId": random.randint(1, 100),
            "deviceId": get_or_create_device_id(),
            "userAgent": {
                "deviceType": profile["deviceType"],
                "locale": "ru",
                "deviceLocale": "ru",
                "osVersion": profile["osVersion"],
                "deviceName": profile["deviceName"],
                "appVersion": get_latest_app_version(),
                "screen": profile["screen"],
                "timezone": "Europe/Moscow",
                "pushDeviceType": "GCM",
                "arch": profile["arch"],
                "buildNumber": profile["buildNumber"],
            },
        }
        if existing_token:
            payload["token"] = existing_token
            logger.info(
                f"[handshake] Using existing token: {existing_token[:20]}...")
        else:
            logger.info("[handshake] No existing token, starting fresh")

        self.send(6, payload)

    def close(self):
        self._connected = False
        if self.sock:
            try:
                self.sock.close()
            except Exception:
                pass


# --- fetch_once ---
def fetch_once(opcode: int, payload: dict, wait_opcode: int, timeout: float = 15.0, use_token: bool = True):
    saved_token = get_saved_auth_token() if use_token else None
    client = MaxClient()
    client.connect(existing_token=saved_token)
    _fetch_once_active.set()
    try:
        deadline = time.time() + timeout

        # Ждем успешного handshake
        handshake_ok = False
        handshake_response = None
        while time.time() < deadline and not handshake_ok:
            try:
                packet = client.recv_packet()
            except socket.timeout:
                continue
            if packet["opcode"] == 6:
                handshake_response = packet
                handshake_ok = packet["cmd"] == 256
                if handshake_ok:
                    logger.info("[fetch_once] Handshake successful")
                    logger.info(f"[fetch_once] Handshake payload keys: {list(packet.get('payload', {}).keys())}")
                    # Сохраняем callsSeed — нужен для поля mode в OTP-запросе
                    calls_seed = packet.get("payload", {}).get("callsSeed")
                    logger.info(f"[fetch_once] callsSeed from handshake: {calls_seed!r}")
                    if calls_seed is not None:
                        sess = load_session()
                        sess["callsSeed"] = int(calls_seed)
                        save_session(sess)
                        logger.info(f"[fetch_once] callsSeed saved: {calls_seed}")

                        # ВАЖНО: для OTP-запроса (opcode 17, START_AUTH/повторная
                        # отправка) поле 'mode' — это ChatCacheFingerprint,
                        # привязанный сервером к КОНКРЕТНОМУ handshake/сессии, по
                        # которой уходит сам запрос (см. Komet:
                        # AccountModule._requestCodeInternal — там 'mode' считается
                        # из _api.callsSeed уже установленной сессии). Здесь же
                        # каждый fetch_once() открывает новое соединение с новым
                        # callsSeed, а вызывающий код (start_auth/resend_code)
                        # успел посчитать 'mode' ЗАРАНЕЕ, из callsSeed предыдущего
                        # соединения — то есть по факту "не тот" fingerprint.
                        # Сервер в этом случае формально отвечает успехом (токен
                        # выдаётся), но реальная отправка SMS с кодом блокируется
                        # как подозрительная — код не приходит. Пересчитываем
                        # 'mode' здесь, сразу после хендшейка, чтобы он всегда
                        # соответствовал текущей сессии.
                        if opcode == 17 and isinstance(payload, dict) and "phone" in payload:
                            try:
                                fresh_device_id = get_or_create_device_id()
                                payload["mode"] = _compute_auth_mode(int(calls_seed), fresh_device_id)
                                logger.info("[fetch_once] mode recalculated with fresh callsSeed for this session")
                            except Exception as _me:
                                logger.warning(f"[fetch_once] mode recalculation failed: {_me}")
                else:
                    logger.warning(
                        f"[fetch_once] handshake failed: cmd={packet['cmd']}, payload={packet.get('payload')!r}")
                    return packet

        if not handshake_ok:
            logger.warning("[fetch_once] handshake timeout")
            return None

        # Если это операция аутентификации, пропускаем sync
        # (20 — это logout, не имеет отношения к паролю; проверка пароля при
        # входе — отдельный опкод 115, см. Komet: Opcode.authLoginCheckPassword)
        if opcode in [17, 18, 23, 115]:  # START_AUTH, CHECK_CODE, AUTH_CONFIRM (регистрация), LOGIN_CHECK_PASSWORD
            logger.info(f"[fetch_once] Auth operation {opcode}, skipping sync")
        else:
            # Отправляем sync только для не-аутентификационных операций
            sync_payload = {"chatsSync": 0,
                            "contactsSync": 0, "interactive": True}
            if saved_token:
                sync_payload["token"] = saved_token
            client.send(19, sync_payload)

            sync_ok = False
            while time.time() < deadline and not sync_ok:
                try:
                    packet = client.recv_packet()
                except socket.timeout:
                    continue
                if packet["opcode"] == 19:
                    sync_ok = packet["cmd"] == 256
                    if not sync_ok:
                        logger.warning(
                            f"[fetch_once] online-sync failed: {packet.get('payload')!r}")
                        return packet
            if not sync_ok:
                logger.warning("[fetch_once] online-sync timeout")
                return None

        # Добавляем токен только если нужно
        if use_token and "token" not in payload and saved_token:
            payload["token"] = saved_token

        logger.info(
            f"[fetch_once] Sending opcode {opcode} with payload keys: {list(payload.keys())}")
        client.send(opcode, payload)

        # Ждем ответ
        while time.time() < deadline:
            try:
                packet = client.recv_packet()
            except socket.timeout:
                continue
            logger.info(f"[fetch_once] recv opcode={packet['opcode']} cmd={packet['cmd']}")
            if packet["cmd"] == 768:
                logger.warning(f"[fetch_once] error payload: {packet.get('payload')!r}")
            if packet["opcode"] == wait_opcode:
                return packet
            # Также обрабатываем другие ответы
            if packet["opcode"] == wait_opcode + 1 or packet["cmd"] == 768:
                return packet

        logger.warning(
            f"[fetch_once] Timeout waiting for opcode {wait_opcode}")
        return None
    finally:
        _fetch_once_active.clear()
        client.close()


# --- Загрузка файлов и фото ---
# MAX использует два разных опкода в зависимости от типа вложения:
#   87 (FILE_UPLOAD)  — произвольный файл: сервер сразу выдаёт fileId+token,
#                       само тело файла заливается POST'ом без multipart-
#                       обёртки (см. Komet: FileUploader.upload).
#   80 (PHOTO_UPLOAD) — фото: сервер выдаёт только URL, а токен для вложения
#                       возвращается в теле ответа (JSON) после multipart-
#                       загрузки (см. Komet: FileUploader.uploadPhoto).
# В обоих случаях бридж только заливает байты и возвращает token/fileId —
# само сообщение (opcode 64, MSG_SEND) отправляет фронтенд через уже
# открытый /relay, тем же путём, что и обычный текст.
_UPLOAD_MIME_MAP = {
    "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png",
    "gif": "image/gif", "webp": "image/webp", "heic": "image/heic",
    "heif": "image/heic", "bmp": "image/bmp",
}


def _mime_for_filename(filename: str) -> str:
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    return _UPLOAD_MIME_MAP.get(ext, "application/octet-stream")


# --- Flask приложение ---
# Проверяем систему: если рядом с bridge.py есть папка static/ (десктоп-версия) —
# раздаём файлы из неё; если нет (Android-сборка, где index.html лежит прямо
# рядом с bridge.py) — раздаём файлы из папки самого bridge.py.
_BASE_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_CANDIDATE = os.path.join(_BASE_DIR, "static")
STATIC_DIR = _STATIC_CANDIDATE if os.path.isdir(
    _STATIC_CANDIDATE) else _BASE_DIR
logger.info(f"[static] Serving frontend files from: {STATIC_DIR}")


def _find_tg_dir() -> str:
    """Папка интерфейса /tg/ (Telegram Web K).

    На Android bridge.py после OTA-обновления импортируется из hotpatch-папки
    (files/hotpatch), а туда кладутся только bridge.py/index.html/assets и воркеры tg (static/tg
    через OTA не доставляется (~3000 файлов). Сам tg/ лежит рядом с исходниками,
    запечёнными в APK (папка Chaquopy, она есть в sys.path). Поэтому ищем tg/ не
    только рядом с bridge.py, но и по всем путям из sys.path.
    """
    cands = [os.environ.get("MAX_TG_DIR", ""),
             os.path.join(STATIC_DIR, "tg"),
             os.path.join(_BASE_DIR, "tg"),
             os.path.join(_STATIC_CANDIDATE, "tg")]
    cands += [os.path.join(p, "tg") for p in sys.path if p]
    for c in cands:
        if c and os.path.isfile(os.path.join(c, "index.html")):
            return c
    return os.path.join(STATIC_DIR, "tg")


TG_DIR = _find_tg_dir()
TG_OVERLAY_DIR = os.path.join(_BASE_DIR, "tg")  # hotpatch: только изменившиеся файлы tg
logger.info(f"[static] /tg/ interface dir: {TG_DIR}")

app = Flask(__name__, static_folder=STATIC_DIR)
sock = Sock(app)
app.before_request(_classloader_fix_before_request)


@app.errorhandler(Exception)
def handle_uncaught_exception(e):
    """Ловит абсолютно любое исключение, вылетевшее из HTTP-роута, которое

    само не обработало себя через try/except (обычные ветки с логированием
    и понятным jsonify({"error": ...}) уже разбросаны по коду выше и ниже —
    это последний рубеж на случай, если где-то забыли). Раньше необработанное
    исключение в роуте могло уйти дальше как есть; теперь оно всегда
    логируется в консоль и превращается в аккуратный JSON-ответ 500,
    вместо падения сервера/приложения.
    """
    from werkzeug.exceptions import HTTPException
    if isinstance(e, HTTPException):
        # Штатные HTTP-ошибки (404, 405 и т.п.) — не баг, просто отдаём как есть.
        return e
    tb = traceback.format_exc()
    logger.error(f"[unhandled] {request.method} {request.path} -> {e}\n{tb}")
    print(f"[unhandled] {request.method} {request.path} -> {e}\n{tb}",
          file=sys.stderr)
    return jsonify({"error": f"Внутренняя ошибка сервера: {e}"}), 500


def _tg_ui_available() -> bool:
    return os.path.isfile(os.path.join(TG_DIR, "index.html"))


@app.route("/")
def index():
    """Точка входа (её открывают Android WebView и десктоп-окно).

    ПО УМОЛЧАНИЮ — классический интерфейс (static/index.html): он стабильный,
    в нём вход, настройки, боты. Новый интерфейс (Telegram Web K, /tg/) пока
    бета: включается в Настройки -> Интерфейс и запоминается в cookie mx_ui.

      * cookie mx_ui=tg + есть сохранённая сессия + /tg/ есть в сборке -> /tg/;
      * иначе -> классический интерфейс;
      * ?ui=classic — принудительно классический (встраивание настроек в /tg/,
        вход с ?back=tg), настройку НЕ меняет; ?ui=tg — принудительно новый;
      * ?setui=tg|classic — запомнить выбор (cookie на год) и открыть выбранный.
    Для аккаунтов 2..4 параметр ?account=N сохраняется.
    """
    ui = request.args.get("ui")
    setui = request.args.get("setui")
    if setui not in ("tg", "classic"):
        setui = None
    pref = setui or request.cookies.get("mx_ui") or "classic"
    want_tg = ui != "classic" and (
        ui == "tg" or setui == "tg" or (pref == "tg" and get_saved_auth_token()))
    if want_tg and _tg_ui_available():
        n = _cur_acct()
        resp = redirect("/tg/" + (f"?account={n}" if n > 1 else ""))
    else:
        resp = send_from_directory(STATIC_DIR, "index.html")
    if setui:
        resp.set_cookie("mx_ui", setui, max_age=365 * 24 * 3600, samesite="Lax", path="/")
    return resp


@app.route("/api/account/status")
def account_status():
    """Есть ли сохранённая MAX-сессия у аккаунта ?acc=N (нужно /tg/ и автовозврату после входа)."""
    return jsonify({"account": _cur_acct(), "authorized": bool(get_saved_auth_token())})


@app.route("/lottie.min.js")
def serve_lottie_lib():
    """Раздаёт lottie-web из локального кэша (см. ensure_lottie_cached()).
    Если файла ещё нет (например, самый первый запуск — фоновое скачивание
    не успело) — пробуем скачать синхронно прямо сейчас; если и это не
    вышло (офлайн), отдаём 404 — фронтенд уже умеет работать без анимации."""
    if not os.path.exists(LOTTIE_CACHE_FILE):
        ensure_lottie_cached()
    if os.path.exists(LOTTIE_CACHE_FILE):
        return send_from_directory(
            os.path.dirname(LOTTIE_CACHE_FILE),
            os.path.basename(LOTTIE_CACHE_FILE),
            mimetype="application/javascript",
        )
    return ("", 404)


@app.route("/tg/")
def tg_index():
    """Интерфейс на базе Telegram Web K (static/tg), данные — из /relay."""
    try:
        # OTA кладёт страницу /tg/ как ota-index.html: имена ассетов релиза плоские,
        # и "index.html" уже занят классическим интерфейсом.
        page = os.path.join(TG_OVERLAY_DIR, "ota-index.html")
        if not os.path.isfile(page):
            page = os.path.join(TG_DIR, "index.html")
        with open(page, "r", encoding="utf-8") as fh:
            html = fh.read()
        html = html.replace("/*TG_BOOT*/null", json.dumps(_tg_boot_info()), 1)
        resp = Response(html, mimetype="text/html")
        resp.headers["Cache-Control"] = "no-cache"
        return resp
    except Exception as e:
        logger.warning(f"[tg] index inject failed: {e}")
        return _tg_nocache(send_from_directory(TG_DIR, "index.html"), "index.html")


# Файлы /tg/, которые правятся на месте (имя с хэшем прежнее): всегда no-cache, и по ним считается build.
_TG_LIVE_PREFIXES = ("index.worker-", "index-", "mx-ui", "buttonMenu-", "apiManagerProxy-", "settings-", "state-", "sw-")


def _tg_boot_info():
    """build = отпечаток воркеров (имя+размер+mtime). Меняется при любой правке воркера, даже если
    имя файла прежнее — страница по нему принудительно перекачивает воркеры (см. static/tg/index.html)."""
    import hashlib
    dirs = [TG_OVERLAY_DIR, TG_DIR] if TG_OVERLAY_DIR != TG_DIR else [TG_DIR]
    names = set()
    for d in dirs:
        try:
            names.update(n for n in os.listdir(d) if n.startswith(_TG_LIVE_PREFIXES) and n.endswith(".js"))
        except OSError:
            pass
    h = hashlib.md5()
    for n in sorted(names):
        for d in dirs:
            p = os.path.join(d, n)
            if os.path.isfile(p):
                st = os.stat(p)
                h.update(f"{n}:{st.st_size}:{int(st.st_mtime)};".encode())
                break
    return {"build": h.hexdigest()[:10], "files": sorted(names)}


_EMPTY_TGS = ('{"tgs":1,"v":"5.5.2","fr":60,"ip":0,"op":2,"w":512,"h":512,"nm":"empty","ddd":0,"assets":[],'
              '"layers":[{"ddd":0,"ind":1,"ty":4,"nm":"s","sr":1,"ks":{"o":{"a":0,"k":100},"r":{"a":0,"k":0},'
              '"p":{"a":0,"k":[256,256,0]},"a":{"a":0,"k":[0,0,0]},"s":{"a":0,"k":[100,100,100]}},"ao":0,'
              '"shapes":[],"ip":0,"op":2,"st":0,"bm":0}]}')


_TG_HASHED_RE = re.compile(r"-[A-Za-z0-9_-]{8}\.(?:js|css|wasm)$")
_TG_STATIC_EXT = (".png", ".svg", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".otf",
                  ".mp3", ".ogg", ".wav", ".json", ".tgs", ".webmanifest")


def _tg_nocache(resp, rel, live=False):
    """Заголовки кеша для /tg/*.
    Раньше всё отдавалось с Cache-Control: no-cache (дефолт send_from_directory): на каждом запуске браузер
    заново проверял каждый модуль и каждую эмодзи-картинку (сотни запросов, 30+ МБ PNG) — это и тормозило старт.
    Теперь: файлы с хэшем в имени — неизменяемые (год), остальная статика (картинки, шрифты, звуки) — неделя;
    no-cache остаётся у index.html, правимых на месте файлов (_TG_LIVE_PREFIXES, их обновляет build-механизм),
    OTA-оверлея и всего неопознанного."""
    base = os.path.basename(rel)
    if live or rel.endswith(".html") or base.startswith(_TG_LIVE_PREFIXES):
        resp.headers["Cache-Control"] = "no-cache"
    elif _TG_HASHED_RE.search(base):
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif base.lower().endswith(_TG_STATIC_EXT):
        resp.headers["Cache-Control"] = "public, max-age=604800"
    else:
        resp.headers["Cache-Control"] = "no-cache"
    return resp


_STATIC_FALLBACK_NAMES = {"calls.js", "asr.js", "asr-worker.js", "index.html", "manifest.json", "loading.gif", "avatars.json"}


def _baked_static_dirs():
    """Папки из sys.path, где лежит запечённый в APK index.html (кроме текущего STATIC_DIR)."""
    out = []
    cur = os.path.abspath(STATIC_DIR)
    for p in sys.path:
        try:
            if p and os.path.abspath(p) != cur and os.path.isfile(os.path.join(p, "index.html")):
                out.append(p)
        except Exception:
            pass
    return out


@app.route("/<path:filename>")
def static_files(filename):
    # Файлы /tg/* берём из TG_DIR (на Android после OTA они не в STATIC_DIR).
    if filename.startswith("tg/") and len(filename) > 3:
        rel = filename[3:]
        # OTA-оверлей: после hot-update в <hotpatch>/tg лежат только обновлённые
        # воркеры (index.worker-*.js), остальное берём из APK (TG_DIR).
        if TG_OVERLAY_DIR != TG_DIR:
            from werkzeug.security import safe_join
            ov = safe_join(TG_OVERLAY_DIR, rel)
            if ov and os.path.isfile(ov):
                return _tg_nocache(send_from_directory(TG_OVERLAY_DIR, rel), rel, live=True)
        if rel.startswith("assets/tgs/") and rel.endswith(".json") and not os.path.isfile(os.path.join(TG_DIR, rel)):
            # В репозитории нет части анимаций Web K (напр. Folders_1.json): HTML-404 ломал tlottie и открытие вкладки.
            # Отдаём пустую, но валидную Lottie-анимацию.
            return Response(_EMPTY_TGS, mimetype="application/json")
        return _tg_nocache(send_from_directory(TG_DIR, rel), rel)
    # Android: STATIC_DIR = папка hotpatch, а в ней лежит только то, что скачал OTA. Если там нет файла
    # (например, calls.js), берём его из копии, запечённой в APK (папка Chaquopy из sys.path).
    if filename in _STATIC_FALLBACK_NAMES and not os.path.isfile(os.path.join(STATIC_DIR, filename)):
        for d in _baked_static_dirs():
            if os.path.isfile(os.path.join(d, filename)):
                logger.info(f"[static] {filename}: нет в {STATIC_DIR}, отдаю из {d}")
                return send_from_directory(d, filename)
        logger.warning(f"[static] {filename}: не найден ни в {STATIC_DIR}, ни в запечённой копии APK")
    return send_from_directory(STATIC_DIR, filename)


# --- Серверный LRU-кэш медиа-прокси (/lottie, /img) ---------------------------------
# Браузер в инкогнито ничего не кэширует, а Web K ждёт загрузки стикеров (по одному)
# перед показом сообщений. Повторные запросы того же URL отдаём из памяти.
_MEDIA_CACHE = collections.OrderedDict()
_MEDIA_CACHE_BYTES = 0
_MEDIA_CACHE_MAX = 64 * 1024 * 1024
_MEDIA_CACHE_ITEM_MAX = 2 * 1024 * 1024
_media_cache_lock = threading.Lock()


_IMG_DISK_DIR = os.getenv("IMG_CACHE_DIR", os.path.join(os.path.dirname(MESSAGES_CACHE_FILE) or ".", "img_cache"))
_IMG_DISK_MAX = 150 * 1024 * 1024
_IMG_DISK_TTL = 30 * 24 * 3600
_img_disk_state = {"pruned": False}


def _img_disk_path(kind, url):
    return os.path.join(_IMG_DISK_DIR, kind + "-" + hashlib.sha1(url.encode("utf-8")).hexdigest())


def _img_disk_get(kind, url):
    p = _img_disk_path(kind, url)
    try:
        st = os.stat(p)
        if time.time() - st.st_mtime > _IMG_DISK_TTL:
            return None
        with open(p, "rb") as f:
            raw = f.read()
        head, _, data = raw.partition(b"\n")
        if not data:
            return None
        os.utime(p, None)  # «свежесть» для LRU-чистки
        return head.decode("utf-8", "replace"), data
    except Exception:
        return None


def _img_disk_put(kind, url, content_type, data):
    try:
        os.makedirs(_IMG_DISK_DIR, exist_ok=True)
        p = _img_disk_path(kind, url)
        tmp = p + ".tmp"
        with open(tmp, "wb") as f:
            f.write((content_type or "image/jpeg").replace("\n", " ").encode("utf-8") + b"\n" + data)
        os.replace(tmp, p)
        if not _img_disk_state["pruned"]:
            _img_disk_state["pruned"] = True
            threading.Thread(target=_img_disk_prune, daemon=True).start()
    except Exception as e:
        logger.debug(f"[img cache] disk put failed: {e}")


def _img_disk_prune():
    """Один раз за запуск: выкидываем просроченное и самое старое, пока кеш больше лимита."""
    try:
        items = []
        total = 0
        now = time.time()
        for n in os.listdir(_IMG_DISK_DIR):
            p = os.path.join(_IMG_DISK_DIR, n)
            try:
                st = os.stat(p)
            except OSError:
                continue
            if n.endswith(".tmp") or now - st.st_mtime > _IMG_DISK_TTL:
                try:
                    os.remove(p)
                except OSError:
                    pass
                continue
            items.append((st.st_mtime, st.st_size, p))
            total += st.st_size
        if total > _IMG_DISK_MAX:
            items.sort()
            for _, size, p in items:
                if total <= _IMG_DISK_MAX * 0.8:
                    break
                try:
                    os.remove(p)
                    total -= size
                except OSError:
                    pass
    except Exception:
        pass


def _media_cache_get(kind, url):
    with _media_cache_lock:
        hit = _MEDIA_CACHE.get((kind, url))
        if hit is not None:
            _MEDIA_CACHE.move_to_end((kind, url))
            return hit
    disk = _img_disk_get(kind, url)
    if disk:
        _media_cache_put(kind, url, disk[0], disk[1], persist=False)
    return disk


def _media_cache_put(kind, url, content_type, data, persist=True):
    global _MEDIA_CACHE_BYTES
    if not data or len(data) > _MEDIA_CACHE_ITEM_MAX:
        return
    if persist:
        _img_disk_put(kind, url, content_type, data)
    with _media_cache_lock:
        old = _MEDIA_CACHE.pop((kind, url), None)
        if old is not None:
            _MEDIA_CACHE_BYTES -= len(old[1])
        _MEDIA_CACHE[(kind, url)] = (content_type, data)
        _MEDIA_CACHE_BYTES += len(data)
        while _MEDIA_CACHE_BYTES > _MEDIA_CACHE_MAX and _MEDIA_CACHE:
            _, (_, d) = _MEDIA_CACHE.popitem(last=False)
            _MEDIA_CACHE_BYTES -= len(d)


@app.route("/lottie")
def proxy_lottie():
    """Прокси для Lottie-JSON анимированных стикеров (fd.oneme.ru/getfile?rq=...).
    Нужен отдельно от /img, т.к. отдаёт JSON, а не картинку, и хост другой."""
    url = request.args.get("url", "")
    # Раньше пускали только fd.oneme.ru — стикеры с других CDN-поддоменов MAX получали 400 и не грузились.
    # Проверяем базовый домен, как в /img.
    allowed_hosts = ("oneme.ru", "okcdn.ru", "max.ru", "selcdn.net")

    if not url.startswith("https://"):
        return "", 400

    host = urllib.parse.urlparse(url).hostname or ""
    if not any(host == h or host.endswith(f".{h}") for h in allowed_hosts):
        logger.warning(f"[lottie proxy] host not allowed: {host}")
        return "", 400

    _hit = _media_cache_get("lottie", url)
    if _hit:
        return Response(_hit[1], content_type=_hit[0], headers={"Cache-Control": "public, max-age=86400"})

    try:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-S911B)", "Referer": "https://web.max.ru/"},
        )
        data = None
        last_err = None
        for _attempt in range(2):  # один повтор при обрыве/таймауте/5xx
            try:
                with urllib.request.urlopen(req, timeout=12) as resp:
                    data = resp.read()
                break
            except urllib.error.HTTPError as he:
                last_err = f"HTTP {he.code}"
                if he.code < 500:
                    break
            except Exception as ex:
                last_err = str(ex)
        if data is None:
            logger.warning(f"[lottie proxy] upstream failed for {url}: {last_err}")
            return "", 502

        # Lottie-стикеры (как и Telegram .tgs) часто приходят gzip-сжатым JSON,
        # а не просто с Content-Encoding: gzip — распаковываем по магическим байтам.
        if data[:2] == b"\x1f\x8b":
            try:
                data = gzip.decompress(data)
            except Exception as e:
                logger.warning(
                    f"[lottie proxy] gzip decompress failed for {url}: {e}")
                return "", 502

        _media_cache_put("lottie", url, "application/json", data)
        return Response(data, content_type="application/json", headers={"Cache-Control": "public, max-age=86400"})
    except Exception as e:
        logger.warning(f"[lottie proxy] failed for {url}: {e}")
        return "", 502


@app.route("/img")
def proxy_image():
    url = request.args.get("url", "")
    # Раньше здесь был список ТОЧНЫХ поддоменов ("i.oneme.ru", "iv.okcdn.ru",
    # "st.max.ru", "selcdn.net") — а CDN картинок/историй MAX использует
    # множество разных поддоменов (например "s.oneme.ru" для фото историй,
    # который в этот список не попадал) и отдавал 400 на легитимные ссылки.
    # Проверяем базовый домен целиком, а не конкретный поддомен.
    allowed_base_domains = ("oneme.ru", "okcdn.ru", "max.ru", "selcdn.net")

    if not url.startswith("https://"):
        return "", 400

    host = urllib.parse.urlparse(url).hostname or ""
    if not any(host == h or host.endswith(f".{h}") for h in allowed_base_domains):
        return "", 400

    _hit = _media_cache_get("img", url)
    if _hit:
        return Response(_hit[1], content_type=_hit[0], headers={"Cache-Control": "public, max-age=604800, immutable"})

    try:
        data = None
        content_type = "image/jpeg"
        last_err = None
        # Один повтор при транзиентной ошибке (обрыв/таймаут) — CDN картинок
        # MAX иногда отвечает не с первого раза, особенно для каналов с
        # большими фото; раньше единственная попытка с таймаутом 8с считалась
        # окончательным провалом.
        # В больших/старых группах много фото догружается почти
        # одновременно (по клику пачками) — CDN иногда отвечает 502/503 под
        # нагрузкой, хотя ссылка рабочая. Раньше было 2 попытки без паузы;
        # теперь для 5xx/сетевых ошибок — 4 попытки с нарастающей паузой.
        # 4xx (истёкшая подписанная ссылка) как и раньше не повторяем.
        max_attempts = 4
        for attempt in range(max_attempts):
            try:
                req = urllib.request.Request(
                    url,
                    headers={
                        "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-S911B)", "Referer": "https://web.max.ru/"},
                )
                with urllib.request.urlopen(req, timeout=20) as resp:
                    data = resp.read()
                    content_type = resp.headers.get("Content-Type", "image/jpeg")
                break
            except urllib.error.HTTPError as e:
                last_err = e
                try:
                    body_preview = e.read(300).decode("utf-8", "replace")
                except Exception:
                    body_preview = ""
                host = urllib.parse.urlsplit(url).netloc
                logger.warning(
                    f"[img proxy] HTTP {e.code} for host={host} (попытка {attempt + 1}/{max_attempts}): "
                    f"{e.reason} | тело ответа: {body_preview!r}"
                )
                if 400 <= e.code < 500:
                    break
            except Exception as e:
                last_err = e
                logger.warning(f"[img proxy] попытка {attempt + 1}/{max_attempts} неудачна для {url}: {e}")
            if attempt < max_attempts - 1:
                time.sleep(0.4 * (attempt + 1))
        if data is None:
            raise last_err or Exception("unknown error")
        _media_cache_put("img", url, content_type, data)
        return Response(data, content_type=content_type, headers={"Cache-Control": "public, max-age=604800, immutable"})
    except Exception as e:
        logger.warning(f"[img proxy] failed for {url}: {e}")
        return "", 502


@app.route("/video")
def proxy_video():
    url = request.args.get("url", "")
    logger.info(f"[video proxy] Request for: {url}")

    if not url or not (url.startswith("https://") or url.startswith("http://")):
        logger.warning(f"[video proxy] Invalid URL: {url}")
        return "", 400

    range_header = request.headers.get("Range")
    req_headers = {
        "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-S911B)",
        "Referer": "https://web.max.ru/",
    }
    if range_header:
        req_headers["Range"] = range_header

    try:
        req = urllib.request.Request(url, headers=req_headers)
        upstream = urllib.request.urlopen(req, timeout=30)
        logger.info(f"[video proxy] Success, status: {upstream.status}")
    except urllib.error.HTTPError as e:
        logger.warning(f"[video proxy] HTTPError: {e}")
        if e.code == 416:
            # Range за пределами файла: отдаём 416 как есть (плеер/воркер tg
            # по нему понимает конец файла), а не 502
            h = {}
            if e.headers and e.headers.get("Content-Range"):
                h["Content-Range"] = e.headers.get("Content-Range")
            return Response("", status=416, headers=h)
        return "", 502
    except Exception as e:
        logger.warning(f"[video proxy] failed: {e}")
        return "", 502

    status = upstream.status
    content_type = upstream.headers.get("Content-Type", "video/mp4")
    content_range = upstream.headers.get("Content-Range")
    content_length = upstream.headers.get("Content-Length")
    accept_ranges = upstream.headers.get("Accept-Ranges", "bytes")

    def generate():
        try:
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                yield chunk
        finally:
            upstream.close()

    out_headers = {"Accept-Ranges": accept_ranges,
                   "Cache-Control": "public, max-age=3600"}
    if content_range:
        out_headers["Content-Range"] = content_range
    if content_length:
        out_headers["Content-Length"] = content_length

    return Response(
        stream_with_context(generate()),
        status=status,
        content_type=content_type,
        headers=out_headers,
    )


@app.route("/api/start-auth", methods=["POST"])
def start_auth():
    """Начинает аутентификацию - запрос OTP"""
    data = request.get_json(force=True)
    phone = data.get("phone", "").strip().replace(r"[\s\-\(\)]", "")

    if not phone or phone == "+7":
        return jsonify({"error": "Укажите номер телефона"}), 400

    logger.info(f"[auth] Starting auth for {phone}")

    try:
        # Payload из Komet account.dart: phone + type + language + mode
        _auth_payload = {"phone": phone, "type": "START_AUTH", "language": "ru"}
        _sess0 = load_session()
        _seed0 = _sess0.get("callsSeed")
        _did0  = _sess0.get("deviceId") or ""
        if _seed0 is not None and _did0:
            try:
                _auth_payload["mode"] = _compute_auth_mode(int(_seed0), _did0)
                logger.info("[auth] mode field added")
            except Exception as _me:
                logger.warning(f"[auth] mode failed: {_me}")
        packet = fetch_once(
            17,
            _auth_payload,
            wait_opcode=17,
            timeout=15,
            use_token=False
        )
    except Exception as e:
        logger.warning(f"[auth] Start auth failed: {e}")
        return jsonify({"error": str(e)}), 500

    # ВАЖНО: раньше здесь был фолбэк "если в сессии уже лежит otpToken —
    # считаем успехом", в расчёте на то, что параллельный /relay мог успеть
    # сохранить токен от дублирующего запроса. На деле recv_loop (relay)
    # НИГДЕ не сохраняет otpToken — это делают только start_auth()/
    # resend_code() сами. Поэтому тот otpToken в сессии — просто протухший
    # токен от предыдущего (возможно, давнего) запуска, а cmd=768 здесь —
    # настоящая ошибка сервера. Фолбэк маскировал её и врал про "успех",
    # из-за чего код не приходил, а UI показывал, что всё ОК. Теперь любая
    # ошибка (cmd != 256) логируется целиком и отдаётся пользователю как есть.
    if not packet or packet["cmd"] != 256:
        error_payload = packet.get("payload") if packet else None
        error_msg = (error_payload or {}).get(
            "localizedMessage", "Ошибка отправки кода") if packet else "Нет ответа"
        logger.warning(
            f"[auth] START_AUTH rejected: cmd={packet.get('cmd') if packet else None} "
            f"payload={error_payload!r}")
        return jsonify({"error": error_msg}), 502

    # Сохраняем OTP токен
    otp_token = packet.get("payload", {}).get("token")
    logger.info(f"[auth] Server response cmd={packet.get('cmd')} payload keys={list(packet.get('payload', {}).keys())} payload={packet.get('payload', {})!r}")
    if otp_token:
        sess = load_session()
        sess["otpToken"] = otp_token
        sess["phone"] = phone
        save_session(sess)
        logger.info(f"[auth] OTP token saved: {otp_token[:20]}...")

    # Иностранные номера: вместо SMS сервер присылает callOutParams — пользователь
    # сам звонит на выданный номер (Komet: CallOutParams / call_out_controller.dart)
    callout = None
    _co = (packet.get("payload") or {}).get("callOutParams")
    if isinstance(_co, dict) and isinstance(_co.get("trackId"), str) and _co.get("trackId"):
        try:
            _ttl = int(_co.get("ttl") or 0)
            _poll = int(_co.get("pollingInterval") or 0)
        except (TypeError, ValueError):
            _ttl = _poll = 0
        if _ttl > 0 and _poll > 0:
            callout = {"trackId": _co["trackId"], "ttl": _ttl, "pollingInterval": _poll}
            sess = load_session()
            sess["callOutTrackId"] = _co["trackId"]
            save_session(sess)
            logger.info(f"[auth] call-out вместо SMS: опрос раз в {_poll} мс, ttl {_ttl} мс")
        else:
            logger.warning(f"[auth] callOutParams без trackId/ttl/pollingInterval: {_co!r}")
    if callout:
        return jsonify({"success": True, "message": "Нужен звонок", "callOut": callout})
    return jsonify({"success": True, "message": "Код отправлен"})


@app.route("/api/call-out/check", methods=["POST"])
def call_out_check():
    """Опрос статуса звонка (opcode 294, AUTH_CHECK_CALL). status: 0 номер не выдан,
    1 номер выдан (callNumber), 2 проверка пройдена, 3 время вышло."""
    data = request.get_json(force=True, silent=True) or {}
    track_id = data.get("trackId") or load_session().get("callOutTrackId")
    if not track_id:
        return jsonify({"error": "Нет trackId — сначала запросите вход"}), 400
    try:
        packet = fetch_once(294, {"trackId": track_id}, wait_opcode=294,
                            timeout=15, use_token=False)
    except Exception as e:
        logger.warning(f"[auth] call-out check failed: {e}")
        return jsonify({"error": str(e)}), 500
    if not packet or packet.get("cmd") != 256:
        pl = (packet or {}).get("payload") or {}
        return jsonify({"error": pl.get("localizedMessage", "Не удалось проверить звонок")}), 502
    pl = packet.get("payload") or {}
    num = pl.get("callNumber")
    return jsonify({"status": pl.get("status"),
                    "callNumber": num if isinstance(num, str) and num else None})


@app.route("/api/call-out/login", methods=["POST"])
def call_out_login():
    """Вход после успешного звонка (opcode 291, AUTH_BY_TRACK). Ответ разбирается так же,
    как ответ на код из SMS: LOGIN / REGISTER / пароль."""
    data = request.get_json(force=True, silent=True) or {}
    track_id = data.get("trackId") or load_session().get("callOutTrackId")
    if not track_id:
        return jsonify({"error": "Нет trackId — сначала запросите вход"}), 400
    try:
        packet = fetch_once(291, {"trackId": track_id}, wait_opcode=291,
                            timeout=20, use_token=False)
    except Exception as e:
        logger.warning(f"[auth] call-out login failed: {e}")
        return jsonify({"error": str(e)}), 500
    resp = _verify_packet(packet)
    sess = load_session()
    sess.pop("callOutTrackId", None)
    save_session(sess)
    return resp


@app.route("/api/verify-code", methods=["POST"])
def verify_code():
    """Подтверждает код и проверяет, нужен ли пароль"""
    data = request.get_json(force=True)
    code = data.get("code", "").strip()

    sess = load_session()
    otp_token = sess.get("otpToken")
    phone = sess.get("phone")

    if not code:
        return jsonify({"error": "Введите код"}), 400
    if not otp_token:
        return jsonify({"error": "Сначала запросите код"}), 400

    logger.info(f"[auth] Verifying code for {phone}")

    try:
        packet = fetch_once(
            18,
            {
                "token": otp_token,
                "verifyCode": code,
                "authTokenType": "CHECK_CODE",
                "phone": phone
            },
            wait_opcode=18,
            timeout=15,
            use_token=False
        )
    except Exception as e:
        logger.warning(f"[auth] Verify code failed: {e}")
        return jsonify({"error": str(e)}), 500

    return _verify_packet(packet)


def _verify_packet(packet):
    """Разбор ответа на проверку кода / вход по звонку: токены LOGIN/REGISTER или пароль."""
    sess = load_session()
    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502

    payload = packet.get("payload", {})

    # Проверяем, требует ли сервер пароль
    if payload.get("passwordChallenge"):
        challenge = payload["passwordChallenge"]
        logger.info(f"[auth] Password required. Hint: {challenge.get('hint')}")

        # Сохраняем данные для проверки пароля
        sess["passwordTrackId"] = challenge.get("trackId")
        sess["passwordHint"] = challenge.get("hint", "")
        sess["passwordEmail"] = challenge.get("email", "")
        save_session(sess)

        return jsonify({
            "needPassword": True,
            "hint": challenge.get("hint", ""),
            "email": challenge.get("email", ""),
            "trackId": challenge.get("trackId", "")
        })

    if packet["cmd"] != 256:
        error_msg = payload.get("localizedMessage", "Неверный код")
        return jsonify({"error": error_msg}), 502

    # Сохраняем основной токен (без пароля)
    token_attrs = payload.get("tokenAttrs", {})
    if "LOGIN" in token_attrs:
        new_token = token_attrs["LOGIN"].get("token")
        if new_token:
            save_auth_token(new_token)
            sess = load_session()
            sess.pop("otpToken", None)
            sess.pop("phone", None)
            save_session(sess)
            logger.info(
                f"[auth] Auth successful! Token saved: {new_token[:20]}...")
            return jsonify({"success": True, "message": "Авторизация успешна", "needPassword": False})

    # Номер новый, аккаунта ещё нет — сервер вместо LOGIN присылает REGISTER
    # (см. Komet: VerifyCodeResult.registerToken / isRegistration в
    # account_models.dart). Этот токен точно так же сохраняем как обычный
    # auth-токен — Komet делает ровно это в AccountModule.verifyCode ещё ДО
    # завершения регистрации, потому что тот же токен используется и для
    # запроса AUTH_CONFIRM (opcode 23), и как обычный session-токен после.
    # Фронту говорим, что нужно показать форму "введите имя".
    if "REGISTER" in token_attrs:
        register_token = token_attrs["REGISTER"].get("token")
        if register_token:
            save_auth_token(register_token)
            sess = load_session()
            sess.pop("otpToken", None)
            save_session(sess)
            logger.info(
                f"[auth] New phone number, registration required. Token saved: {register_token[:20]}...")
            return jsonify({"needRegistration": True, "message": "Аккаунт не найден — нужна регистрация"})

    auth_token = payload.get("authToken") or payload.get("token")
    if auth_token:
        save_auth_token(auth_token)
        sess = load_session()
        sess.pop("otpToken", None)
        sess.pop("phone", None)
        save_session(sess)
        logger.info(
            f"[auth] Auth token saved from payload: {auth_token[:20]}...")
        return jsonify({"success": True, "message": "Авторизация успешна", "needPassword": False})

    logger.warning(f"[auth] Unexpected response: {payload}")
    return jsonify({"error": "Неожиданный ответ сервера"}), 502


@app.route("/api/complete-registration", methods=["POST"])
def complete_registration():
    """Завершает регистрацию нового аккаунта — opcode 23 (AUTH_CONFIRM в
    Komet, см. AccountModule.completeRegistration в account.dart). Дергается
    фронтом после verify-code, если тот ответил needRegistration=true.

    Токен на этом этапе уже сохранён как обычный auth-токен функцией
    verify_code() выше (это тот самый REGISTER-токен из tokenAttrs) —
    Komet делает то же самое: сохраняет sessionToken сразу после CHECK_CODE,
    ещё до вызова completeRegistration."""
    data = request.get_json(force=True)
    first_name = (data.get("firstName") or "").strip()
    last_name = (data.get("lastName") or "").strip()

    if not first_name:
        return jsonify({"error": "Введите имя"}), 400

    token = get_saved_auth_token()
    if not token:
        return jsonify({"error": "Сначала подтвердите код из SMS"}), 400

    reg_payload = {
        "token": token,
        "tokenType": "REGISTER",
        "firstName": first_name,
    }
    if last_name:
        reg_payload["lastName"] = last_name

    logger.info(f"[auth] Completing registration, firstName={first_name!r}")

    try:
        packet = fetch_once(
            23,
            reg_payload,
            wait_opcode=23,
            timeout=15,
            use_token=False
        )
    except Exception as e:
        logger.warning(f"[auth] complete-registration failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet or packet["cmd"] != 256:
        error_payload = packet.get("payload") if packet else None
        error_msg = (error_payload or {}).get(
            "localizedMessage", "Не удалось завершить регистрацию") if packet else "Нет ответа"
        logger.warning(f"[auth] AUTH_CONFIRM rejected: {error_payload!r}")
        return jsonify({"error": error_msg}), 502

    resp_payload = packet.get("payload", {})
    profile_map = resp_payload.get("profile")
    if not isinstance(profile_map, dict):
        logger.warning(f"[auth] Unexpected AUTH_CONFIRM response: {resp_payload!r}")
        return jsonify({"error": "Неожиданный ответ сервера"}), 502

    account_id = (profile_map.get("contact") or {}).get("id")
    logger.info(f"[auth] Registration complete, accountId={account_id}")
    return jsonify({"success": True, "message": "Регистрация завершена"})


@app.route("/api/verify-password", methods=["POST"])
def verify_password():
    """Отправляет пароль для двухфакторной аутентификации.

    Опкод — 115 (authLoginCheckPassword в Komet), не 18 (это проверка
    OTP-кода) и не 20 (это logout). Payload минимальный — только trackId
    и password, без token/authTokenType/phone."""
    data = request.get_json(force=True)
    password = data.get("password", "").strip()

    sess = load_session()
    otp_token = sess.get("otpToken")
    phone = sess.get("phone")
    track_id = sess.get("passwordTrackId")

    if not password:
        return jsonify({"error": "Введите пароль"}), 400
    if not otp_token or not track_id:
        return jsonify({"error": "Сначала запросите код"}), 400

    logger.info(f"[auth] Verifying password for {phone}, trackId={track_id}")

    payload = {
        "trackId": track_id,
        "password": password,
    }

    try:
        packet = fetch_once(
            115,
            payload,
            wait_opcode=115,
            timeout=10,
            use_token=False,
        )
    except Exception as e:
        logger.warning(f"[auth] verify-password exception: {e}")
        return jsonify({"error": str(e)}), 502

    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502

    if packet.get("cmd") == 256:
        payload_data = packet.get("payload", {}) or {}

        token_attrs = payload_data.get("tokenAttrs", {})
        new_token = token_attrs.get("LOGIN", {}).get(
            "token") if isinstance(token_attrs, dict) else None
        if not new_token:
            new_token = payload_data.get(
                "authToken") or payload_data.get("token")

        if new_token:
            save_auth_token(new_token)

        sess = load_session()
        for key in ["otpToken", "phone", "passwordTrackId", "passwordHint", "passwordEmail"]:
            sess.pop(key, None)
        save_session(sess)

        logger.info(
            "[auth] Password check succeeded, token saved" if new_token else "[auth] Password check succeeded, no token in response")
        return jsonify({"success": True, "message": "Авторизация успешна"})

    if packet.get("cmd") == 768:
        error_msg = packet.get("payload", {}).get(
            "localizedMessage") or packet.get("payload", {}).get("message", "")
        logger.warning(f"[auth] Password check failed: {error_msg}")

        if packet.get("payload", {}).get("passwordChallenge"):
            challenge = packet["payload"]["passwordChallenge"]
            sess["passwordTrackId"] = challenge.get("trackId")
            sess["passwordHint"] = challenge.get("hint", "")
            save_session(sess)

        return jsonify({"error": error_msg or "Неверный пароль"}), 400

    logger.warning(f"[auth] Password check: unexpected response {packet}")
    return jsonify({"error": "Не удалось подтвердить пароль"}), 502


@app.route("/api/resend-code", methods=["POST"])
def resend_code():
    """Повторно отправляет код подтверждения"""
    sess = load_session()
    phone = sess.get("phone")

    if not phone:
        return jsonify({"error": "Сначала запросите код"}), 400

    logger.info(f"[resend] Resending code to {phone}")

    try:
        packet = fetch_once(
            17,
            _build_otp_payload(phone, "START_AUTH"),
            wait_opcode=17,
            timeout=15,
            use_token=False
        )
    except Exception as e:
        logger.warning(f"[resend] failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet or packet["cmd"] != 256:
        error_msg = packet.get("payload", {}).get(
            "localizedMessage", "Не удалось отправить код") if packet else "Нет ответа"
        return jsonify({"error": error_msg}), 502

    otp_token = packet.get("payload", {}).get("token")
    if otp_token:
        sess["otpToken"] = otp_token
        save_session(sess)
        logger.info(f"[resend] New OTP token saved: {otp_token[:20]}...")

    return jsonify({"success": True, "message": "Код отправлен повторно"})


@app.route("/api/check-auth", methods=["GET"])
def check_auth():
    """Проверяет статус авторизации"""
    token = get_saved_auth_token()
    if token:
        return jsonify({"authenticated": True})
    return jsonify({"authenticated": False})


# --- Версия самого MAX Client (не путать с FALLBACK_APP_VERSION выше —
# это версия ОРИГИНАЛЬНОГО приложения MAX, которую мы подделываем в
# userAgent для протокола). Здесь — версия НАШЕГО клиента, для пункта
# "О приложении" в настройках. ---
# На десктопной сборке пакета/APK нет, поэтому дефолт задаётся через
# переменную окружения (см. desktop_launcher.py / сборочные скрипты) —
# если не задана, честно показываем "dev".
APP_OWN_VERSION_FALLBACK = os.getenv("MAXCLIENT_VERSION", "dev")


def _get_own_app_version():
    """На Android читаем versionName/versionCode из PackageInfo через
    Chaquopy (см. android/app/build.gradle — versionCode/versionName
    подставляются при сборке из ANDROID_VERSION_CODE/ANDROID_VERSION_NAME).
    На десктопе такого пакета нет — отдаём фолбэк из переменной окружения."""
    if _android_context is not None:
        try:
            pm = _android_context.getPackageManager()
            pkg_name = _android_context.getPackageName()
            info = pm.getPackageInfo(pkg_name, 0)
            return {
                "platform": "android",
                "versionName": str(info.versionName),
                "versionCode": int(info.versionCode),
            }
        except Exception as e:
            logger.warning(f"[app-version] failed to read PackageInfo: {e}")
    return {
        "platform": "desktop",
        "versionName": APP_OWN_VERSION_FALLBACK,
        "versionCode": None,
    }


@app.route("/api/app-version", methods=["GET"])
def get_app_version():
    """Отдаёт версию клиента для страницы 'О приложении' в настройках."""
    return jsonify(_get_own_app_version())


# --- Hot-версия (OTA-патч без переустановки APK) — см. подробное описание
# механизма в android/.../OtaUpdater.kt. Здесь дублируем часть его логики
# на Python-стороне, чтобы показать в "О приложении" установленную и
# последнюю опубликованную hot-версию, даже без похода в сам обновлятор. ---

_HOTFIX_RELEASES_URL = "https://api.github.com/repos/suscersal/maxclient/releases?per_page=10"
_latest_hotfix_cache = {"version": None, "checkedAt": 0.0}
# Не дёргаем GitHub API при каждом заходе на страницу настроек — у него
# довольно жёсткий rate-limit для анонимных (без токена) запросов.
_LATEST_HOTFIX_CACHE_TTL = 300


def _get_current_hotfix_version():
    """Установленная hot-версия — читаем то же SharedPreferences
    ("ota_prefs" / "hot_version"), что пишет OtaUpdater.kt при каждом
    успешном hot-обновлении. На десктопе такого патчера нет — None."""
    if _android_context is None:
        return None
    try:
        # MODE_PRIVATE = 0
        prefs = _android_context.getSharedPreferences("ota_prefs", 0)
        return prefs.getString("hot_version", None)
    except Exception as e:
        logger.warning(
            f"[hotfix] failed to read hot_version from SharedPreferences: {e}")
        return None


def _get_latest_hotfix_version():
    """Та же логика, что и checkAndUpdate() в OtaUpdater.kt: смотрим
    последние 10 релизов, среди них сами выбираем самый новый по
    created_at (порядок /releases не гарантирован GitHub'ом), ищем в его
    ассетах version.json и берём поле version. Кэшируем на 5 минут."""
    now = time.time()
    if (_latest_hotfix_cache["version"] is not None
            and now - _latest_hotfix_cache["checkedAt"] < _LATEST_HOTFIX_CACHE_TTL):
        return _latest_hotfix_cache["version"]
    try:
        req = urllib.request.Request(
            _HOTFIX_RELEASES_URL,
            headers={"Accept": "application/vnd.github+json"},
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            releases = json.loads(resp.read().decode("utf-8"))
        if not releases:
            return _latest_hotfix_cache["version"]
        newest = max(releases, key=lambda r: r.get("created_at", ""))
        version = None
        for asset in newest.get("assets", []):
            if asset.get("name") == "version.json":
                vreq = urllib.request.Request(
                    asset["browser_download_url"],
                    headers={"Accept": "application/vnd.github+json"},
                )
                with urllib.request.urlopen(vreq, timeout=8) as vresp:
                    manifest = json.loads(vresp.read().decode("utf-8"))
                version = manifest.get("version")
                break
        if version is not None:
            _latest_hotfix_cache["version"] = version
            _latest_hotfix_cache["checkedAt"] = now
        return version if version is not None else _latest_hotfix_cache["version"]
    except Exception as e:
        logger.warning(f"[hotfix] failed to check latest hotfix version: {e}")
        return _latest_hotfix_cache["version"]


@app.route("/api/hotfix-version", methods=["GET"])
def get_hotfix_version():
    """Установленная и последняя опубликованная hot-версия — для страницы
    'О приложении'. Отдельный роут от /api/app-version, т.к. проверка
    последней версии ходит в сеть (GitHub API) и не должна тормозить
    обычную загрузку страницы настроек."""
    current = _get_current_hotfix_version()
    latest = _get_latest_hotfix_version()
    logger.debug(
        f"[hotfix][debug] current={current!r} latest={latest!r} "
        f"up_to_date={current == latest if (current and latest) else None}")
    return jsonify({
        "current": current,
        "latest": latest,
        "upToDate": bool(current and latest and current == latest),
    })


# --- Уведомление о новой версии APK (как showUpdatePrompt в roblox-studio-web, но проверка на стороне сервера).
# Берём только stable-релизы (не draft/prerelease): hot-update релизы помечены prerelease и ставятся сами (OtaUpdater).
# versionCode APK = номер запуска CI; в названии релиза он есть как «MAX Client <tag> (v1.N)», иначе — в теге build-N. ---

_UPDATE_RELEASES_URL = "https://api.github.com/repos/suscersal/maxclient/releases?per_page=30"
_update_cache = {"latest": None, "checkedAt": 0.0}
_UPDATE_CACHE_TTL = 600   # у GitHub API жёсткий лимит для анонимных запросов


def _release_version(rel):
    """(versionCode, versionName|None) из stable-релиза или None, если номер понять нельзя."""
    m = re.search(r"\(v(\d+\.(\d+))\)", rel.get("name") or "")
    if m:
        return int(m.group(2)), m.group(1)
    m = re.match(r"^build-(\d+)$", rel.get("tag_name") or "")
    if m:
        return int(m.group(1)), None
    return None


def _pick_apk_asset(rel):
    """APK из ассетов релиза (release-сборка предпочтительнее debug) или None."""
    assets = [a for a in (rel.get("assets") or [])
              if isinstance(a, dict) and str(a.get("name", "")).lower().endswith(".apk") and a.get("browser_download_url")]
    assets.sort(key=lambda a: ("debug" in str(a["name"]).lower(), str(a["name"])))
    return assets[0] if assets else None


def _pick_latest_stable(releases):
    best = None
    for rel in releases if isinstance(releases, list) else []:
        if not isinstance(rel, dict) or rel.get("draft") or rel.get("prerelease"):
            continue
        ver = _release_version(rel)
        if ver is None:
            continue
        if best is None or ver[0] > best["versionCode"]:
            apk = _pick_apk_asset(rel) or {}
            best = {"tag": rel.get("tag_name"), "versionCode": ver[0], "versionName": ver[1],
                    "url": rel.get("html_url") or "https://github.com/suscersal/maxclient/releases/latest",
                    "apkUrl": apk.get("browser_download_url"), "apkName": apk.get("name"), "apkSize": apk.get("size")}
    return best


def _get_latest_stable_release():
    now = time.time()
    if now - _update_cache["checkedAt"] < _UPDATE_CACHE_TTL:
        return _update_cache["latest"]
    try:
        req = urllib.request.Request(_UPDATE_RELEASES_URL, headers={"Accept": "application/vnd.github+json"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            releases = json.loads(resp.read().decode("utf-8"))
        _update_cache["latest"] = _pick_latest_stable(releases)
        _update_cache["checkedAt"] = now
    except Exception as e:
        logger.warning(f"[update-check] не удалось получить релизы: {e}")
        _update_cache["checkedAt"] = now - _UPDATE_CACHE_TTL + 60   # повторим через минуту
    return _update_cache["latest"]


@app.route("/api/update-check", methods=["GET"])
def update_check():
    """Есть ли stable-релиз новее установленного APK. На десктопе versionCode нет — сравнивать не с чем."""
    cur = _get_own_app_version()
    latest = _get_latest_stable_release()
    code = cur.get("versionCode")
    available = bool(latest and code is not None and latest["versionCode"] > code)
    return jsonify({"current": cur, "latest": latest, "available": available})


@app.route("/api/device-settings", methods=["GET"])
def get_device_settings():
    sess = load_session()
    return jsonify({
        "deviceId": get_or_create_device_id(),
        "profile": get_device_profile_id(),
        "profiles": {pid: p["label"] for pid, p in DEVICE_PROFILES.items()},
        "customDeviceName": sess.get("customDeviceName"),
        "catalogCount": len(load_device_catalog()),
    })


@app.route("/api/device-settings", methods=["POST"])
def set_device_settings():
    data = request.get_json(force=True) or {}
    profile_id = data.get("profile")
    custom_name = data.get("customDeviceName")
    if custom_name:
        if not set_custom_device_name(custom_name):
            return jsonify({"error": "invalid device name"}), 400
        return jsonify({"ok": True, "profile": "custom", "customDeviceName": custom_name})
    if not profile_id or not set_device_profile_id(profile_id):
        return jsonify({"error": "unknown profile"}), 400
    return jsonify({"ok": True, "profile": profile_id})


@app.route("/api/device-settings/regenerate", methods=["POST"])
def regenerate_device_settings():
    new_id = regenerate_device_id()
    logger.info(f"[device] deviceId regenerated: {new_id}")
    return jsonify({"ok": True, "deviceId": new_id})


@app.route("/api/device-catalog", methods=["GET"])
def get_device_catalog():
    """Поиск по полному (скачанному из интернета) каталогу устройств Google
    Play. ?q=строка фильтрует по подстроке (регистронезависимо), ?limit=
    ограничивает число результатов (по умолчанию 50 — каталог насчитывает
    десятки тысяч моделей, отдавать его целиком на каждый запрос смысла
    нет)."""
    catalog = load_device_catalog()
    q = (request.args.get("q") or "").strip().lower()
    try:
        limit = min(int(request.args.get("limit", 50)), 200)
    except ValueError:
        limit = 50
    if q:
        matches = [name for name in catalog if q in name.lower()]
    else:
        matches = catalog
    return jsonify({
        "total": len(catalog),
        "matches": matches[:limit],
        "matchCount": len(matches),
        "ready": len(catalog) > 0,
    })


@app.route("/api/device-catalog/refresh", methods=["POST"])
def refresh_device_catalog():
    """Принудительно перекачивает каталог устройств с сайта Google, не
    дожидаясь недельного авто-обновления. Запускается в фоне, чтобы не
    держать HTTP-запрос открытым на всё время скачивания CSV."""
    threading.Thread(target=lambda: ensure_device_catalog_cached(
        force=True), daemon=True).start()
    return jsonify({"ok": True, "refreshing": True})


# --- TinyASR (распознавание на устройстве, WASM в браузере) -------------------
# Бридж только раздаёт файлы: при первом запросе качает их с GitHub (фиксированный
# коммит, проверка sha256) и кладёт рядом с сессией. tinyasr и модели — GPL-3.0.
_TINYASR_BASE = ("https://raw.githubusercontent.com/dkaraush/tinyasr/"
                 "39021c5372df3d311c9968583c60331e03ab097b/")
_TINYASR_FILES = {
    "tinyasr.wasm": ("web/tinyasr.wasm",
        "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7"),
    "tinyasr-relaxed.wasm": ("web/tinyasr-relaxed.wasm",
        "02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d"),
    "en-ru-uk.tzf.gz": ("models/en-ru-uk.tzf.gz",
        "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53"),
    "silero_vad.onnx.gz": ("models/silero_vad.onnx.gz",
        "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13"),
}
_tinyasr_lock = threading.Lock()


@app.route("/tinyasr/<name>")
def tinyasr_file(name):
    import hashlib
    if name not in _TINYASR_FILES:
        return jsonify({"error": "неизвестный файл"}), 404
    rel, digest = _TINYASR_FILES[name]
    folder = os.path.join(os.path.dirname(os.path.abspath(SESSION_FILE)), "tinyasr")
    path = os.path.join(folder, name)
    with _tinyasr_lock:
        if not os.path.isfile(path):
            try:
                with urllib.request.urlopen(_TINYASR_BASE + rel, timeout=120) as resp:
                    data = resp.read()
                if hashlib.sha256(data).hexdigest() != digest:
                    raise ValueError("не сошлась контрольная сумма")
                os.makedirs(folder, exist_ok=True)
                with open(path + ".part", "wb") as f:
                    f.write(data)
                os.replace(path + ".part", path)
            except Exception as e:
                logger.warning(f"[tinyasr] {name}: {e}")
                return jsonify({"error": f"не удалось скачать {name}: {e}"}), 502
    return send_from_directory(folder, name, mimetype="application/octet-stream")


@app.route("/api/transcribe/max-native", methods=["POST"])
def transcribe_via_max_native():
    """Расшифровка через штатную серверную функцию самого MAX (opcode 202,
    AUDIO_TRANSCRIPTION — см. протокол в Komet: lib/backend/modules/messages.dart
    requestTranscription()). Это официальная фича сервиса для авторизованных
    пользователей (есть тумблер приватности AUDIO_TRANSCRIPTION_ENABLED в
    настройках аккаунта) — сервер MAX сам расшифровывает голосовое и
    возвращает текст, ничего никуда стороннее не уходит, работает от твоей
    же сессии. Не требует ни своего сервера, ни ключей Yandex/Groq.
    Ожидает {chatId, messageId, mediaId}."""
    data = request.get_json(force=True) or {}
    chat_id = data.get("chatId")
    message_id = data.get("messageId")
    media_id = data.get("mediaId")
    if chat_id is None or message_id is None or media_id is None:
        return jsonify({"error": "chatId, messageId и mediaId обязательны"}), 400

    payload = {
        "chatId": int(chat_id),
        "messageId": int(message_id),
        "mediaId": int(media_id),
    }
    try:
        packet = fetch_once(202, payload, wait_opcode=202, timeout=20)
    except Exception as e:
        logger.warning(f"[transcribe][max-native] failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet:
        return jsonify({"error": "Нет ответа от сервера MAX"}), 502

    # Если сервер ответил ошибкой (cmd=768), fetch_once всё равно вернёт этот
    # пакет — но реальная причина лежит в payload.localizedMessage/errorCode,
    # а не в transcriptionStatus. Раньше это ниже молча превращалось в
    # неинформативное "status=-1", что и мешало понять настоящую ошибку.
    if packet.get("cmd") == 768:
        err_payload = packet.get("payload") or {}
        logger.warning(
            f"[transcribe][max-native] сервер вернул ошибку (cmd=768): {err_payload!r}")
        msg = (err_payload.get("localizedMessage")
               or err_payload.get("message")
               or str(err_payload)
               or "неизвестная ошибка сервера")
        return jsonify({"error": f"MAX API error: {msg}", "raw": err_payload}), 502

    resp_payload = packet.get("payload") or {}
    if not isinstance(resp_payload, dict):
        return jsonify({"error": "Некорректный ответ сервера"}), 502

    status = resp_payload.get("transcriptionStatus", -1)
    if status != 1:
        logger.warning(
            f"[transcribe][max-native] неожиданный payload (opcode={packet.get('opcode')}, cmd={packet.get('cmd')}): {resp_payload!r}")
        return jsonify({"error": f"Сервер не смог расшифровать (status={status})", "raw": resp_payload}), 502

    text = resp_payload.get("transcription") or ""
    # transcriptionStatus == 1 означает, что сервер УСПЕШНО обработал аудио —
    # пустая строка тут легитимный результат (в ролике/кружке просто не было
    # речи), а не ошибка. Раньше это отдавалось как 502, из-за чего фронт
    # показывал "Пустой результат распознавания" красным, будто что-то
    # сломалось, хотя расшифровка отработала штатно.
    return jsonify({"text": text, "cached": False, "provider": "max_native"})


@app.route("/api/transcribe/settings", methods=["GET"])
def get_transcribe_settings():
    return jsonify(_get_transcribe_settings())


@app.route("/api/transcribe/settings", methods=["POST"])
def set_transcribe_settings():
    data = request.get_json(force=True) or {}
    requested_engine = (data.get("onDeviceEngine") or "").strip() or None
    if requested_engine and requested_engine not in TRANSCRIBE_ONDEVICE_ENGINES:
        return jsonify({"error": f"onDeviceEngine должен быть одним из {TRANSCRIBE_ONDEVICE_ENGINES}"}), 400
    requested_provider = (data.get("provider") or "").strip() or None
    if requested_provider and requested_provider not in TRANSCRIBE_PROVIDERS:
        return jsonify({"error": f"provider должен быть одним из {TRANSCRIBE_PROVIDERS}"}), 400
    cfg = _save_transcribe_settings({
        "enabled": data.get("enabled"),
        "url": (data.get("url") or "").strip() or None,
        "model": (data.get("model") or "").strip() or None,
        "language": (data.get("language") or "").strip() or None,
        "onDeviceEngine": requested_engine,
        # provider="yandex" — сторонний облачный сервис (Yandex SpeechKit),
        # аудио уходит за пределы устройства/локального сервера на серверы
        # Яндекса. Явно фиксируем это здесь же, рядом с сохранением ключа.
        "provider": requested_provider,
        "yandexApiKey": (data.get("yandexApiKey") or "").strip() or None,
        "yandexFolderId": (data.get("yandexFolderId") or "").strip() or None,
        "groqApiKey": (data.get("groqApiKey") or "").strip() or None,
    })
    # On-device отключён (см. transcribe_voice_message) — модели Vosk/Whisper
    # больше не скачиваем автоматически при включении, чтобы не тратить
    # память/трафик телефона впустую. Расшифровка идёт только через внешний
    # провайдер (url/yandex/groq).
    return jsonify(_get_transcribe_settings())


@app.route("/api/debug/java-diag", methods=["GET"])
def debug_java_diag():
    """Дёрнуть вручную (curl/браузер на телефоне: http://127.0.0.1:<port>/api/debug/java-diag)
    или посмотреть в logcat/debug-консоли по тегу [java-diag] — результат
    туда пишется в любом случае."""
    return jsonify(_java_import_diagnostics())


@app.route("/api/transcribe/model-status", methods=["GET"])
def transcribe_model_status():
    # ?engine=vosk|whisper — статус конкретного движка (напр. чтобы UI мог
    # показать прогресс скачивания второго движка, пока активен первый).
    # Без параметра — статус текущего выбранного в настройках движка, как и
    # раньше, плюс сведения по обоим движкам под ключами vosk/whisper.
    requested = request.args.get("engine")
    if requested and requested not in TRANSCRIBE_ONDEVICE_ENGINES:
        return jsonify({"error": f"engine должен быть одним из {TRANSCRIBE_ONDEVICE_ENGINES}"}), 400
    current_engine = requested or _get_transcribe_settings()["onDeviceEngine"]
    return jsonify({
        **_ondevice_model_state(current_engine),
        "engine": current_engine,
        "onDeviceSupported": _android_context is not None,
        "vosk": _asr_model_state,
        "whisper": _whisper_model_state,
    })


@app.route("/api/transcribe/model/download", methods=["POST"])
def transcribe_model_download():
    data = request.get_json(silent=True) or {}
    requested = data.get("engine") or request.args.get("engine")
    if requested and requested not in TRANSCRIBE_ONDEVICE_ENGINES:
        return jsonify({"error": f"engine должен быть одним из {TRANSCRIBE_ONDEVICE_ENGINES}"}), 400
    engine = requested or _get_transcribe_settings()["onDeviceEngine"]
    threading.Thread(target=_ensure_ondevice_model_cached,
                     args=(engine,), daemon=True).start()
    return jsonify({"started": True, "engine": engine})


@app.route("/api/transcribe/model", methods=["DELETE"])
def transcribe_model_delete():
    requested = request.args.get("engine")
    if requested and requested not in TRANSCRIBE_ONDEVICE_ENGINES:
        return jsonify({"error": f"engine должен быть одним из {TRANSCRIBE_ONDEVICE_ENGINES}"}), 400
    engine = requested or _get_transcribe_settings()["onDeviceEngine"]
    _delete_ondevice_model(engine)
    return jsonify({"ok": True, "engine": engine})


@app.route("/api/transcribe/model/import", methods=["POST"])
def transcribe_model_import():
    """Ручной импорт модели вместо скачивания по фиксированному URL —
    актуально, если авто-скачиваемая модель не устраивает по качеству:
    для Whisper можно принести любой .bin whisper.cpp (например
    ggml-large-v3-turbo.bin — точнее small, но и заметно тяжелее); для
    Vosk — любой .zip с моделью с alphacephei.com/vosk/models (например
    полную vosk-model-ru-0.42 вместо small).

    Ожидает multipart/form-data с полем "file" и query-параметром
    ?engine=vosk|whisper. Файл льётся на диск потоково через f.save() —
    для моделей в сотни МБ–гигабайты важно не грузить их целиком в память
    (в отличие от /api/upload-file, который читает f.read() для мелких
    вложений)."""
    requested = request.args.get("engine")
    if requested and requested not in TRANSCRIBE_ONDEVICE_ENGINES:
        return jsonify({"error": f"engine должен быть одним из {TRANSCRIBE_ONDEVICE_ENGINES}"}), 400
    engine = requested or _get_transcribe_settings()["onDeviceEngine"]

    f = request.files.get("file")
    if f is None:
        return jsonify({"error": "Файл не передан"}), 400

    state = _ondevice_model_state(engine)
    with (_asr_model_lock if engine == "vosk" else _whisper_model_lock):
        if state["downloading"]:
            return jsonify({"error": "Уже идёт скачивание модели — дождитесь окончания или перезапустите приложение"}), 409
        state.update({"downloading": True, "error": None,
                     "downloadedBytes": 0, "totalBytes": 0})

    _ensure_asr_download_dir()  # общая для обоих движков директория кеша
    suffix = ".zip" if engine == "vosk" else ".bin"
    tmp_path = os.path.join(os.path.dirname(
        SESSION_FILE), f"_import_{engine}_{uuid.uuid4().hex}{suffix}")
    try:
        f.save(tmp_path)
        if os.path.getsize(tmp_path) == 0:
            state["error"] = "Пустой файл"
            return jsonify({"error": "Пустой файл"}), 400

        ok = _install_vosk_model_from_zip(
            tmp_path) if engine == "vosk" else _install_whisper_model_from_file(tmp_path)
        if not ok:
            return jsonify({"error": state.get("error") or "Не удалось установить модель", "engine": engine}), 400
        logger.info(f"[transcribe] {engine} model imported manually")
        return jsonify({"ok": True, "engine": engine})
    except Exception as e:
        logger.warning(f"[transcribe] model import ({engine}) failed: {e}")
        state["error"] = str(e)
        return jsonify({"error": str(e)}), 500
    finally:
        state["downloading"] = False
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass


@app.route("/api/transcribe/progress", methods=["GET"])
def get_transcribe_progress():
    """Пошаговый прогресс ТЕКУЩЕГО (последнего) запроса на распознавание —
    опрашивается фронтом каждые несколько секунд, ПОКА основной POST
    /api/transcribe ещё висит без ответа. Позволяет увидеть, на каком
    именно шаге застряло: скачивание аудио / декодирование / загрузка
    модели в JNI / сам инференс whisper_full."""
    with _transcribe_progress_lock:
        p = dict(_transcribe_progress)
    if p.get("startedAt"):
        p["elapsedSec"] = round(time.time() - p["startedAt"], 1)
        p["sinceLastUpdateSec"] = round(time.time() - p["updatedAt"], 1)
    return jsonify(p)


@app.route("/api/transcribe", methods=["POST"])
def transcribe_voice_message():
    """Расшифровывает голосовое сообщение. Ожидает {messageId, url}, где
    url — это attach.baseUrl/fileUrl/url с фронта (тот же адрес, что уходит
    в /video?url=... для проигрывания). Результат кэшируется по messageId,
    повторный вызов для того же сообщения просто отдаёт кэш (если не
    передан force=true).
    Сначала пробуем выбранный в настройках on-device движок — Vosk (лёгкий,
    ~40 МБ) или Whisper (точнее, 466 МБ) — если его модель скачана, и только
    если он недоступен/не готов — fallback на внешний сервер из настроек
    (если задан url)."""
    data = request.get_json(force=True) or {}
    message_id = data.get("messageId")
    url = data.get("url")
    force = bool(data.get("force"))

    if not message_id or not url:
        return jsonify({"error": "messageId and url are required"}), 400

    if not force:
        cached = _get_cached_transcript(message_id)
        if cached:
            return jsonify({"text": cached["text"], "cached": True})

    cfg = _get_transcribe_settings()
    if not cfg["enabled"]:
        return jsonify({"error": "Расшифровка аудио выключена в настройках"}), 400

    engine = cfg["onDeviceEngine"]
    ondevice_state = _ondevice_model_state(engine)

    _set_transcribe_progress("download", f"скачиваем аудио: {url[:80]}…")
    try:
        audio_bytes, content_type = _download_audio_bytes(url)
        _set_transcribe_progress(
            "download", f"скачано {len(audio_bytes)} байт, content-type={content_type}")
    except Exception as e:
        logger.warning(f"[transcribe] failed to download audio: {e}")
        _set_transcribe_progress("error", f"скачивание аудио: {e}")
        return jsonify({"error": f"Не удалось скачать аудио: {e}"}), 502

    text = None
    ondevice_error = None
    ondevice_diag = None
    # Базовая диагностика запроса — кладём всегда, независимо от результата,
    # чтобы при пустом/неверном распознавании было видно во фронтовой
    # debug-консоли, что вообще происходило на сервере (без доступа к
    # логам самого процесса bridge.py, что на Android недоступно без adb).
    _base_diag = {
        "engine": engine,
        "onDeviceReady": ondevice_state.get("ready"),
        "audioBytesDownloaded": len(audio_bytes),
        "audioContentType": content_type,
        "language": cfg.get("language"),
    }
    if False and ondevice_state.get("ready"):
        # On-device (Vosk/Whisper) отключён по решению пользователя — жрал
        # лимиты/ресурсы телефона. Распознавание теперь идёт только через
        # внешний провайдер (см. ниже: cfg["url"] / provider custom|yandex|groq).
        # Код оставлен нетронутым на случай, если понадобится вернуть.
        _t0 = time.time()
        try:
            # Раньше вызов мог зависнуть навсегда (JNI-вызов
            # WhisperBridge.transcribe без встроенного таймаута — на слабом
            # устройстве для длинного сообщения инференс маленькой модели
            # всё равно может идти минутами, а если процесс где-то залип —
            # то и бесконечно). Заворачиваем в отдельный поток с таймаутом,
            # чтобы HTTP-запрос гарантированно получил ответ, а не висел
            # молча — сам фоновый поток при этом всё равно может доработать
            # позже (JNI-вызов извне не прервать), но пользователь хотя бы
            # увидит понятную ошибку вместо вечного "Распознаю…".
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as _pool:
                _future = _pool.submit(
                    _run_transcribe_ondevice_dispatch, audio_bytes, engine, cfg["language"])
                try:
                    text = _future.result(timeout=TRANSCRIBE_ONDEVICE_TIMEOUT)
                except concurrent.futures.TimeoutError:
                    raise TimeoutError(
                        f"распознавание не уложилось в {TRANSCRIBE_ONDEVICE_TIMEOUT}с "
                        f"(движок: {engine}) — вероятно, слишком длинное сообщение "
                        f"или устройство не тянет модель")
            _base_diag["ondeviceResultLen"] = len(text or "")
            _base_diag["ondeviceElapsedSec"] = round(time.time() - _t0, 1)
        except Exception as e:
            ondevice_error = e
            _set_transcribe_progress("error", f"{e}")
            logger.warning(
                f"[transcribe] on-device ({engine}) failed after "
                f"{time.time() - _t0:.1f}s: {e}\n{traceback.format_exc()}")
            ondevice_diag = _java_import_diagnostics()
            ondevice_diag.update(_base_diag)
            ondevice_diag["ondeviceElapsedSec"] = round(time.time() - _t0, 1)
            ondevice_diag["exception"] = str(e)
            ondevice_diag["traceback"] = traceback.format_exc()

    _has_external = bool(cfg.get("url")) or cfg.get(
        "provider") in ("yandex", "groq")
    if not text and _has_external:
        try:
            text = _run_transcribe(audio_bytes, content_type)
        except Exception as e:
            logger.warning(f"[transcribe] fallback server failed: {e}")
            if ondevice_error is not None:
                return jsonify({
                    "error": f"Локально: {ondevice_error}; сервер: {e}",
                    "diag": ondevice_diag or _base_diag,
                }), 502
            return jsonify({"error": "Внешний сервис распознавания недоступен. "
                            "Проверьте адрес/ключ провайдера в настройках.",
                            "diag": _base_diag}), 502

    if not text:
        if not ondevice_state.get("ready") and not _has_external:
            return jsonify({"error": "Внешний провайдер расшифровки не настроен — "
                            "укажите url (custom) или ключ (yandex/groq) в настройках"}), 400
        return jsonify({
            "error": f"Не удалось распознать речь: {ondevice_error or 'пустой результат'}",
            "diag": ondevice_diag or _base_diag,
        }), 502

    return jsonify({"text": text, "cached": False})


@app.route("/api/scam-check/settings", methods=["GET"])
def get_scam_check_settings():
    return jsonify(_get_scam_check_settings())


@app.route("/api/scam-check/settings", methods=["POST"])
def set_scam_check_settings():
    data = request.get_json(force=True) or {}
    prev_model_id = _get_scam_check_settings()["onDeviceModelId"]
    requested_model_id = data.get("onDeviceModelId")
    if requested_model_id is not None and requested_model_id not in _ondevice_models():
        return jsonify({"error": f"unknown onDeviceModelId: {requested_model_id}"}), 400
    cfg = _save_scam_check_settings({
        "enabled": data.get("enabled"),
        "url": (data.get("url") or "").strip() or None,
        "model": (data.get("model") or "").strip() or None,
        "hfToken": data.get("hfToken") if "hfToken" in data else None,
        "onDeviceModelId": requested_model_id,
    })
    new_model_id = cfg.get("onDeviceModelId") or DEFAULT_ONDEVICE_MODEL_ID
    if requested_model_id and requested_model_id != prev_model_id:
        # Модель сменили — сбрасываем движок и, если старый файл больше не
        # нужен (не совпадает с новым выбором), удаляем его, чтобы не копить
        # несколько .task-файлов на телефоне одновременно.
        if prev_model_id in _ondevice_models():
            delete_gemma_model(prev_model_id)
        global _llm_engine, _llm_init_error, _llm_init_failed_for_mtime
        with _llm_engine_lock:
            _llm_engine = None
            _llm_init_error = None
            _llm_init_failed_for_mtime = None
        _model_download_state.update({
            "ready": False, "downloading": False, "error": None,
            "downloadedBytes": 0, "totalBytes": 0,
        })
    if cfg.get("enabled") and _android_context is not None and not os.path.exists(_model_file_path(new_model_id)):
        threading.Thread(target=ensure_gemma_model_cached, args=(
            new_model_id,), daemon=True).start()
    return jsonify({"ok": True, **cfg, "onDevice": _android_context is not None})


@app.route("/api/scam-check/models", methods=["GET"])
def scam_check_list_models():
    """Каталог доступных on-device моделей для селектора в настройках —
    какая сейчас выбрана и скачана ли она уже."""
    current = _get_scam_check_settings()["onDeviceModelId"]
    items = []
    for model_id, info in _ondevice_models().items():
        items.append({
            "id": model_id,
            "label": info["label"],
            "selected": model_id == current,
            "downloaded": os.path.exists(_model_file_path(model_id)),
        })
    return jsonify({"models": items, "current": current})


@app.route("/api/scam-check/model-status", methods=["GET"])
def scam_check_model_status():
    """Фронт опрашивает это, пока показывает прогресс-бар скачивания."""
    return jsonify({
        "onDeviceSupported": _android_context is not None,
        "modelReady": os.path.exists(_model_file_path()),
        "llmInitError": _llm_init_error,
        **_model_download_state,
    })


@app.route("/api/scam-check/model", methods=["DELETE"])
def scam_check_delete_model():
    """Удаляет скачанную on-device модель с диска (кнопка в настройках)."""
    removed = delete_gemma_model()
    return jsonify({"ok": True, "removed": removed})


@app.route("/api/scam-check/model/redownload", methods=["POST"])
def scam_check_redownload_model():
    """Повторно запускает скачивание — например, после того как пользователь
    вписал HF-токен и хочет исправить прошлую ошибку 401."""
    if _android_context is None:
        return jsonify({"error": "not on Android"}), 400
    if os.path.exists(_model_file_path()):
        return jsonify({"ok": True, "alreadyReady": True})
    threading.Thread(target=ensure_gemma_model_cached, daemon=True).start()
    return jsonify({"ok": True, "started": True})


@app.route("/api/scam-check/model/scan-local", methods=["GET"])
def scam_check_scan_local():
    """Ищет .task-файлы, уже лежащие на устройстве (Downloads, папки
    мессенджеров/браузера) — для UI 'нашли модель на диске, использовать
    её вместо скачивания?'. Не требует Android-контекста для запуска (на
    десктопе просто вернёт пустой список, т.к. типичных Android-путей нет)."""
    found = scan_for_local_task_files()
    current = _current_ondevice_model_id()
    return jsonify({
        "files": found,
        "currentModelId": current,
        # Готовый кандидат для текущей выбранной модели — если есть, фронт
        # может сразу предложить кнопку "использовать этот файл" одним тапом.
        "matchForCurrent": next(
            (f for f in found if f["validZip"]
             and f["matchedModelId"] == current),
            None,
        ),
    })


@app.route("/api/scam-check/model/use-local", methods=["POST"])
def scam_check_use_local():
    """Подставляет выбранный пользователем локальный .task файл вместо
    скачивания. path — обязателен (взять из /scan-local); modelId —
    опционально, для какой модели из каталога сохранить (по умолчанию —
    текущая выбранная в настройках)."""
    data = request.get_json(force=True) or {}
    path = (data.get("path") or "").strip()
    model_id = data.get("modelId") or _current_ondevice_model_id()
    if not path:
        return jsonify({"error": "path required"}), 400
    if not os.path.isfile(path):
        return jsonify({"error": "file not found"}), 404
    is_tflite = path.lower().endswith(".tflite")
    if not is_tflite and not zipfile.is_zipfile(path):
        return jsonify({"error": "not a valid .task (zip) or .tflite file"}), 400
    if model_id not in _ondevice_models():
        return jsonify({"error": "unknown modelId"}), 400
    dest = _model_file_path(model_id)
    try:
        tmp_dest = dest + ".part"
        shutil.copy2(path, tmp_dest)
        os.replace(tmp_dest, dest)
    except OSError as e:
        return jsonify({"error": f"copy failed: {e}"}), 500
    size = os.path.getsize(dest)
    _model_download_state.update({
        "downloading": False, "ready": True, "error": None,
        "downloadedBytes": size, "totalBytes": size,
    })
    logger.info(f"[scam-check] adopted local file {path} as model {model_id}")
    return jsonify({"ok": True, "modelId": model_id, "size": size})


_text_classifier = None
_text_classifier_path = None
_text_classifier_lock = threading.Lock()


def _get_text_classifier(model_path):
    """Ленивая инициализация MediaPipe TextClassifier — отдельный движок от
    LlmInference (используется для .tflite-классификаторов вроде
    scam-detector-ru.tflite, в отличие от генеративных .task/Gemma).
    Пересоздаёт классификатор, если путь к файлу модели поменялся (сменили
    модель в настройках)."""
    global _text_classifier, _text_classifier_path
    with _text_classifier_lock:
        if _text_classifier is None or _text_classifier_path != model_path:
            from com.google.mediapipe.tasks.text.textclassifier import TextClassifier
            from com.google.mediapipe.tasks.core import BaseOptions
            base_options = BaseOptions.builder().setModelAssetPath(model_path).build()
            options = TextClassifier.TextClassifierOptions.builder() \
                .setBaseOptions(base_options).build()
            _text_classifier = TextClassifier.createFromOptions(
                _android_context, options)
            _text_classifier_path = model_path
        return _text_classifier


def _run_scam_check_classifier(model_path, user_content):
    """Путь инференса для .tflite-классификаторов (kind == 'classifier') —
    в отличие от LlmInference с промптом, отдаёт готовые скоры по классам
    напрямую, без парсинга сгенерированного текстом JSON — быстрее и не
    может сломаться на невалидном выводе модели."""
    classifier = _get_text_classifier(model_path)
    result = classifier.classify(user_content)
    categories = result.classificationResult().classifications().get(0).categories()
    scores = {}
    for i in range(categories.size()):
        cat = categories.get(i)
        scores[str(cat.categoryName())] = float(cat.score())
    scam_score = scores.get("scam", 0.0)
    return {
        "is_scam": scam_score > 0.5,
        "confidence": max(0, min(100, round(scam_score * 100))),
        "reason": "on-device classifier",
    }


def _run_scam_check(text: str, context: str = "") -> dict:
    """Общая логика: on-device -> fallback на внешний сервер. Используется и
    одиночным роутом /api/scam-check, и массовым сканером всех чатов
    (scan_all_cached_chats). Кидает исключение при полном отказе (обе ветки
    недоступны/сломаны) — вызывающий код сам решает, что делать с ошибкой.

    context — несколько предыдущих сообщений того же чата (опционально),
    чтобы модель судила не голую фразу без разговора вокруг, а с учётом
    того, что обсуждали до этого."""
    cfg = _get_scam_check_settings()
    if not cfg["enabled"]:
        raise RuntimeError("disabled")
    text = (text or "").strip()[:2000]
    if not text:
        raise RuntimeError("empty text")
    context = (context or "").strip()[:1500]

    if context:
        user_content_early = (
            "Предыдущие сообщения в этом чате (для контекста, самое старое "
            "первым):\n" + context +
            "\n\nПроверяемое сообщение (оцени именно его, с учётом контекста выше):\n" + text
        )
    else:
        user_content_early = text

    current_model_id = _current_ondevice_model_id()
    current_model_info = _ondevice_models().get(current_model_id, {})
    if current_model_info.get("kind") == "classifier" and _android_context is not None \
            and os.path.exists(_model_file_path(current_model_id)):
        try:
            return _run_scam_check_classifier(
                _model_file_path(current_model_id), user_content_early)
        except Exception as e:
            logger.warning(
                f"[scam-check] classifier inference failed, falling back: {e}")
            # падаем ниже в обычную ветку LLM/внешний сервер как fallback

    llm = get_on_device_llm()
    on_device_status = (
        "ready" if llm is not None else
        ("no_android_context" if _android_context is None else
         ("model_not_downloaded" if not os.path.exists(_model_file_path()) else "init_failed"))
    )
    on_device_error = _llm_init_error if on_device_status == "init_failed" else None
    if context:
        user_content = (
            "Предыдущие сообщения в этом чате (для контекста, самое старое "
            "первым):\n" + context +
            "\n\nПроверяемое сообщение (оцени именно его, с учётом контекста выше):\n" + text
        )
    else:
        user_content = text
    if llm is not None:
        got_lock = _llm_call_lock.acquire(timeout=SCAM_CHECK_ONDEVICE_TIMEOUT)
        if not got_lock:
            on_device_error = "on-device engine busy with another request"
            on_device_status = "engine_busy"
            logger.warning(
                "[scam-check] on-device engine busy (concurrent call), falling back")
        else:
            try:
                prompt = SCAM_CHECK_SYSTEM_PROMPT + "\n\n" + user_content
                # Отдельный одноразовый daemon-поток на каждый вызов (а не общий
                # пул) — если нативный вызов реально зависнет навечно, теряется
                # только этот один поток, а не воркер, который заблокировал бы
                # ВСЕ последующие попытки таймаута.
                _box = {}

                def _call_native():
                    try:
                        _box["content"] = llm.generateResponse(prompt)
                    except Exception as inner_e:
                        _box["error"] = inner_e
                t = threading.Thread(target=_call_native, daemon=True)
                t.start()
                t.join(timeout=SCAM_CHECK_ONDEVICE_TIMEOUT)
                if t.is_alive():
                    raise RuntimeError(
                        f"on-device inference timed out after {SCAM_CHECK_ONDEVICE_TIMEOUT}s")
                if "error" in _box:
                    raise _box["error"]
                content = _box.get("content")
                logger.info(
                    f"[scam-check] on-device raw response: {content!r}")
                verdict = _parse_scam_verdict_text(content)
                return {**verdict, "engine": "on-device",
                        "onDeviceStatus": "ready", "onDeviceError": None}
            except Exception as e:
                on_device_error = str(e)
                on_device_status = "inference_failed"
                logger.warning(
                    f"[scam-check] on-device inference failed, falling back: {e}")
            finally:
                _llm_call_lock.release()

    debug_info = {"onDeviceStatus": on_device_status,
                  "onDeviceError": on_device_error}

    body = json.dumps({
        "model": cfg["model"],
        "messages": [
            {"role": "system", "content": SCAM_CHECK_SYSTEM_PROMPT},
            {"role": "user", "content": user_content},
        ],
        "temperature": 0,
        "stream": False,
    }).encode("utf-8")
    req = urllib.request.Request(
        cfg["url"], data=body,
        headers={"Content-Type": "application/json"}, method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=SCAM_CHECK_TIMEOUT) as resp:
            raw = json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as e:
        # Пробрасываем debug_info дальше вместе с ошибкой, иначе роут
        # /api/scam-check вернёт только generic "no engine available" и
        # настоящая причина отказа on-device движка потеряется.
        e.scam_debug_info = debug_info
        raise
    content = raw["choices"][0]["message"]["content"]
    verdict = _parse_scam_verdict_text(content)
    return {**verdict, "engine": "external", **debug_info}


@app.route("/api/scam-check", methods=["POST"])
def scam_check():
    """Прогоняет текст ОДНОГО сообщения через ИИ и возвращает вердикт (см.
    _run_scam_check). Приоритет: on-device -> fallback на внешний сервер."""
    data = request.get_json(force=True) or {}
    text = (data.get("text") or "").strip()
    context = (data.get("context") or "").strip()
    logger.info(
        f"[scam-check] request received, text_len={len(text)}, context_len={len(context)}")
    if not text:
        return jsonify({"error": "empty text"}), 400
    try:
        result = _run_scam_check(text, context=context)
        # Финальная подстраховка перед отдачей клиенту: каким бы путём ни был
        # получен вердикт, confidence должен быть в [0, 100]. Это дублирует
        # клэмп в _parse_scam_verdict_text(), но защищает и от возможных
        # будущих путей формирования result, которые забудут его вызвать.
        if isinstance(result.get("confidence"), (int, float)) and not isinstance(result.get("confidence"), bool):
            result["confidence"] = max(0, min(100, int(result["confidence"])))
        confidence = result.get("confidence")
        logger.info(
            f"[scam-check] verdict: is_scam={result.get('is_scam')} "
            f"confidence={confidence if confidence is not None else '?'}% "
            f"engine={result.get('engine')} reason={result.get('reason', '')!r} "
            f"text={text[:80]!r}"
        )
        return jsonify(result)
    except RuntimeError as e:
        if str(e) == "disabled":
            return jsonify({"error": "disabled"}), 400
        return jsonify({"error": str(e)}), 400
    except urllib.error.URLError as e:
        resp = {
            "error": "no engine available (on-device model not ready, external server unreachable)",
            "details": str(e),
        }
        debug_info = getattr(e, "scam_debug_info", None)
        if debug_info:
            resp.update(debug_info)
        return jsonify(resp), 502
    except (KeyError, IndexError, TypeError) as e:
        return jsonify({"error": f"unexpected response from external server: {e}"}), 502
    except json.JSONDecodeError as e:
        return jsonify({"error": f"model did not return valid JSON: {e}"}), 502
    except Exception as e:
        logger.warning(f"[scam-check] unexpected error: {e}")
        return jsonify({"error": str(e)}), 502


# --- Массовая проверка всех сохранённых (закэшированных) чатов ---
# Ручная кнопка "Проверить все чаты" в настройках: идёт по messages_cache.json
# (последние MESSAGES_CACHE_LIMIT сообщений на каждый чат, которые и так уже
# лежат на диске для офлайн-режима — см. load_messages_cache/load_chats_cache
# выше), прогоняет каждое чужое сообщение через _run_scam_check и копит
# результаты. Работает в фоновом потоке с прогрессом (тот же паттерн, что у
# скачивания модели), т.к. может быть много сообщений и каждая проверка —
# не мгновенная (особенно on-device на слабом телефоне).
_scan_state = {
    "running": False,
    "checked": 0,
    "total": 0,
    # [{chatId, chatName, msgId, text, confidence, reason, engine, is_scam}]
    # только те, где is_scam == true
    "flagged": [],
    # то же самое, но ВСЕ проверенные сообщения (с процентом скама у
    # каждого) — не только флагнутые. См. scan_all_cached_chats().
    "results": [],
    "error": None,
    "finishedAt": None,
}
_scan_lock = threading.Lock()

# fetch_once active flag — relay skips forwarding while set
_fetch_once_active = threading.Event()
_GHOST_CHATS = set()
_GHOST_ALL = [False]   # глобальное «анти-прочтение» (по Komet 0.5.24: Anti read)
_GHOST_PENDING = {}    # chatId -> последний не отправленный opcode 50, уйдёт после действия пользователя
_ghost_seq = [2000000000]


def scan_all_cached_chats(self_id=None, chat_id_filter=None):
    """Сканирует закэшированные сообщения. Если chat_id_filter задан —
    только этот чат (кнопка «Проверить чат на скам» в профиле чата),
    иначе — все закэшированные чаты сразу.

    Порядок: от НОВЫХ к СТАРЫМ (по полю time, по убыванию) — свежие скам-
    попытки обычно интереснее старой переписки.

    Контекст: модели передаётся не только само сообщение, а ещё несколько
    предыдущих сообщений того же чата (в хронологическом порядке) — иначе
    она "тупо" судит одну фразу без разговора вокруг неё, а обычный скам
    часто понятен только в контексте (кто до этого писал, что обсуждали)."""
    global _scan_state
    with _scan_lock:
        if _scan_state["running"]:
            return
        _scan_state = {"running": True, "checked": 0, "total": 0,
                       "flagged": [], "results": [], "error": None,
                       "finishedAt": None}

    # Сколько предыдущих сообщений того же чата даём модели как контекст.
    SCAN_CONTEXT_SIZE = int(os.getenv("SCAM_CHECK_CONTEXT_SIZE", "5"))

    try:
        chats_cache = load_chats_cache() or {}
        chats_by_id = {str(c.get("id")): c for c in (
            chats_cache.get("chats") or [])}
        messages_cache = load_messages_cache() or {}

        # Для каждого чата — сообщения в ХРОНОЛОГИЧЕСКОМ порядке (по time),
        # чтобы потом строить контекст ("что было до"), а сам список задач
        # на проверку — от новых к старым по времени, уже по всем чатам
        # вместе.
        jobs = []
        for chat_id, entry in messages_cache.items():
            if chat_id_filter is not None and str(chat_id) != str(chat_id_filter):
                continue
            chat_messages = sorted(
                (entry.get("messages") or []), key=lambda m: m.get("time", 0))
            for idx, m in enumerate(chat_messages):
                text = (m.get("text") or "").strip()
                if not text:
                    continue
                context_msgs = chat_messages[max(
                    0, idx - SCAN_CONTEXT_SIZE):idx]
                jobs.append((chat_id, m, context_msgs))

        # Детектор рассылки одного и того же скам-скрипта разным людям с
        # разными суммами/номерами ("отправь любой код", "переведи 3000 /
        # 5000 / 12000 на карту..." и т.п.): нормализуем текст (заменяем все
        # цифры на "#", чтобы конкретная сумма/код не мешали сравнению) и
        # считаем, сколько РАЗНЫХ сообщений (в любых чатах) имеют одинаковый
        # нормализованный текст. Если одно и то же сообщение (с точностью до
        # цифр) встречается 2+ раза — это сильный сигнал копипаст-скама, а
        # не разовая фраза в переписке, и модель должна это знать.
        def _normalize_for_dup_check(t: str) -> str:
            t = re.sub(r"\d+", "#", t.lower())
            t = re.sub(r"\s+", " ", t).strip()
            return t

        dup_counts = {}
        for _, m, _ in jobs:
            norm = _normalize_for_dup_check(m.get("text") or "")
            if len(norm) < 8:  # слишком короткие фразы ("да", "ок") не считаем
                continue
            dup_counts[norm] = dup_counts.get(norm, 0) + 1

        # Новые сначала — по времени самого сообщения, по убыванию.
        jobs.sort(key=lambda job: job[1].get("time", 0), reverse=True)

        _scan_state["total"] = len(jobs)
        logger.info(f"[scam-check][scan-all] starting, {len(jobs)} messages "
                    f"(chat_id_filter={chat_id_filter}) across {len(messages_cache)} cached chats, "
                    f"newest-first, context_size={SCAN_CONTEXT_SIZE}")

        for chat_id, m, context_msgs in jobs:
            text = m.get("text", "")
            chat = chats_by_id.get(str(chat_id))
            chat_name = (chat.get("title")
                         if chat else None) or f"Чат #{chat_id}"
            context_text = "\n".join(
                (cm.get("text") or "").strip() for cm in context_msgs
                if (cm.get("text") or "").strip()
            )
            dup_count = dup_counts.get(_normalize_for_dup_check(text), 0)
            if dup_count >= 2:
                dup_note = (
                    f"[Системная пометка: практически такой же текст "
                    f"(отличия только в цифрах/суммах/номерах) встречается "
                    f"в кэше {dup_count} раз(а) в разных сообщениях — похоже "
                    f"на массовую рассылку одного скам-скрипта с подстановкой "
                    f"разных сумм/номеров разным людям, а не на обычную "
                    f"переписку.]"
                )
                context_text = (context_text + "\n" +
                                dup_note).strip() if context_text else dup_note
            try:
                result = _run_scam_check(text, context=context_text)
                # Та же финальная подстраховка, что и в /api/scam-check —
                # см. комментарий там.
                if isinstance(result.get("confidence"), (int, float)) and not isinstance(result.get("confidence"), bool):
                    result["confidence"] = max(
                        0, min(100, int(result["confidence"])))
                confidence = result.get("confidence")
                is_scam = bool(result.get("is_scam"))
                pct_str = f"{confidence}%" if confidence is not None else "?%"
                # Подробный лог по КАЖДОМУ проверенному сообщению — не только
                # по флагнутым, чтобы по логу можно было видеть процент
                # скама для любого сообщения, даже "чистого".
                logger.info(
                    f"[scam-check][scan-all] [{_scan_state['checked'] + 1}/{_scan_state['total']}] "
                    f"chat={chat_name!r} msgId={m.get('id')} -> {pct_str} "
                    f"(is_scam={is_scam}, engine={result.get('engine')}) "
                    f"text={text[:80]!r}"
                )
                entry = {
                    "chatId": chat_id,
                    "chatName": chat_name,
                    "msgId": m.get("id"),
                    "text": text[:300],
                    "confidence": confidence,
                    "reason": result.get("reason", ""),
                    "engine": result.get("engine"),
                    "is_scam": is_scam,
                    "dupCount": dup_count,
                }
                # Полный список — процент скама есть у КАЖДОГО проверенного
                # сообщения, независимо от вердикта.
                _scan_state["results"].append(entry)
                if is_scam:
                    _scan_state["flagged"].append(entry)
            except Exception as e:
                logger.warning(
                    f"[scam-check][scan-all] failed on message {m.get('id')} "
                    f"in chat {chat_name!r} ({chat_id}): {e}")
            finally:
                _scan_state["checked"] += 1

        _scan_state["flagged"].sort(
            key=lambda f: f.get("confidence") or 0, reverse=True)
        _scan_state["results"].sort(
            key=lambda f: f.get("confidence") or 0, reverse=True)
        logger.info(f"[scam-check][scan-all] done: {_scan_state['checked']} checked, "
                    f"{len(_scan_state['flagged'])} flagged")
    except Exception as e:
        logger.warning(f"[scam-check][scan-all] fatal error: {e}")
        _scan_state["error"] = str(e)
    finally:
        _scan_state["running"] = False
        _scan_state["finishedAt"] = int(time.time() * 1000)


@app.route("/api/scam-check/scan-all", methods=["POST"])
def scam_check_scan_all():
    cfg = _get_scam_check_settings()
    if not cfg["enabled"]:
        return jsonify({"error": "disabled"}), 400
    if _scan_state["running"]:
        return jsonify({"error": "already running"}), 409
    data = request.get_json(force=True, silent=True) or {}
    self_id = data.get("selfId")
    # если задан — сканируем только этот чат
    chat_id_filter = data.get("chatId")
    threading.Thread(target=scan_all_cached_chats,
                     args=(self_id, chat_id_filter), daemon=True).start()
    return jsonify({"ok": True, "started": True})


@app.route("/api/scam-check/scan-all/status", methods=["GET"])
def scam_check_scan_all_status():
    return jsonify(_scan_state)


@app.route("/api/chats-cache", methods=["GET"])
def get_chats_cache():
    """Отдаёт последний сохранённый на диск список чатов для офлайн-режима."""
    cache = load_chats_cache()
    if cache is None:
        return jsonify({"success": False})
    return jsonify({"success": True, "data": cache})


@app.route("/api/chats-cache", methods=["POST"])
def post_chats_cache():
    """Сохраняет присланный список чатов на диск (для показа офлайн)."""
    payload = request.get_json(force=True, silent=True) or {}
    save_chats_cache(payload)
    return jsonify({"success": True})


@app.route("/api/messages-cache", methods=["GET"])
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


@app.route("/api/messages-cache", methods=["POST"])
def post_messages_cache():
    """Сохраняет последние сообщения одного чата на диск (не более
    MESSAGES_CACHE_LIMIT штук — самые свежие по полю time)."""
    payload = request.get_json(force=True, silent=True) or {}
    chat_id = str(payload.get("chatId", ""))
    messages = payload.get("messages")
    if not chat_id or not isinstance(messages, list):
        return jsonify({"success": False, "error": "chatId and messages required"}), 400

    trimmed = sorted(messages, key=lambda m: m.get(
        "time", 0))[-MESSAGES_CACHE_LIMIT:]

    with _messages_lock:
        cache = load_messages_cache()
        cache[chat_id] = {"messages": trimmed, "savedAt": int(time.time() * 1000)}
        save_messages_cache(cache)
    return jsonify({"success": True})


@app.route("/api/img-cache", methods=["GET"])
def get_img_cache_stats():
    """Сколько занимает дисковый кэш картинок (экран «Использование памяти» в /tg/)."""
    files = total = 0
    try:
        for n in os.listdir(_IMG_DISK_DIR):
            try:
                total += os.path.getsize(os.path.join(_IMG_DISK_DIR, n))
                files += 1
            except OSError:
                pass
    except OSError:
        pass
    return jsonify({"files": files, "bytes": total, "limit": _IMG_DISK_MAX})


@app.route("/api/img-cache/clear", methods=["POST"])
def clear_img_cache():
    global _MEDIA_CACHE_BYTES
    removed = 0
    with _media_cache_lock:
        _MEDIA_CACHE.clear()
        _MEDIA_CACHE_BYTES = 0
    try:
        for n in os.listdir(_IMG_DISK_DIR):
            try:
                os.remove(os.path.join(_IMG_DISK_DIR, n))
                removed += 1
            except OSError:
                pass
    except OSError:
        pass
    return jsonify({"ok": True, "removed": removed})


_E2E_KEYS_FILE = os.path.join(os.path.dirname(__file__), "e2e_keys.json")
_e2e_keys_lock = threading.Lock()


def _e2e_keys_load():
    try:
        with open(_E2E_KEYS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


@app.route("/api/e2e-keys", methods=["GET"])
def get_e2e_keys():
    """Ключи E2E-чатов, общие для старого и нового (/tg/) интерфейсов.
    Запись: {status: 'active', k: base64(AES-256), t: ms} или надгробие {status: 'off', t: ms}."""
    with _e2e_keys_lock:
        return jsonify({"success": True, "keys": _e2e_keys_load()})


@app.route("/api/e2e-keys", methods=["POST"])
def post_e2e_keys():
    """Сохраняет (или помечает выключенным) ключ одного чата. Побеждает запись с большим t."""
    payload = request.get_json(force=True, silent=True) or {}
    chat_id = str(payload.get("chatId", ""))
    entry = payload.get("entry")
    if not chat_id or not isinstance(entry, dict):
        return jsonify({"success": False, "error": "chatId and entry required"}), 400
    status = entry.get("status")
    if status not in ("active", "off") or (status == "active" and not entry.get("k")):
        return jsonify({"success": False, "error": "bad entry"}), 400
    clean = {"status": status, "t": int(entry.get("t") or time.time() * 1000)}
    if status == "active":
        clean["k"] = str(entry["k"])
    with _e2e_keys_lock:
        keys = _e2e_keys_load()
        old = keys.get(chat_id)
        if old and int(old.get("t") or 0) > clean["t"]:
            return jsonify({"success": True, "ignored": True})
        keys[chat_id] = clean
        tmp = _E2E_KEYS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(keys, f)
        os.replace(tmp, _E2E_KEYS_FILE)
    return jsonify({"success": True})


@app.route("/api/logout", methods=["POST"])
def logout():
    """Выход из аккаунта"""
    clear_auth_token()
    return jsonify({"success": True, "message": "Вы вышли из аккаунта"})


@app.route("/api/video-url", methods=["GET"])
def video_url():
    """Получает прямой URL видео по videoId и token"""
    video_id = request.args.get("videoId")
    token = request.args.get("token")

    if not video_id or not token:
        return jsonify({"error": "Missing videoId or token"}), 400

    logger.info(f"[video-url] Getting video for id={video_id}")

    try:
        packet = fetch_once(
            83,
            {
                "messageId": 0,
                "chatId": 0,
                "token": token,
                "videoId": int(video_id),
            },
            wait_opcode=83,
            timeout=15
        )
    except Exception as e:
        logger.warning(f"[video-url] failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet or packet["cmd"] != 256:
        logger.warning(f"[video-url] no response, packet: {packet}")
        return jsonify({"error": "No response from MAX"}), 502

    payload = packet.get("payload", {})

    video_url = None
    quality_map = {
        "MP4_1080": "1080p",
        "MP4_720": "720p",
        "MP4_480": "480p",
        "MP4_360": "360p",
        "MP4_240": "240p",
        "MP4_144": "144p"
    }

    for key in quality_map.keys():
        if payload.get(key):
            video_url = payload[key]
            break

    if not video_url and payload.get("HLS"):
        video_url = payload.get("HLS")

    if not video_url and payload.get("EXTERNAL"):
        video_url = payload.get("EXTERNAL")

    if not video_url:
        return jsonify({"error": "No video URL found"}), 404

    return jsonify({"url": video_url})


@app.route("/api/video-sources", methods=["POST"])
def video_sources():
    data = request.get_json(force=True)
    try:
        packet = fetch_once(
            83,
            {
                "messageId": int(data.get("messageId") or 0),
                "chatId": int(data["chatId"]),
                "token": data["token"],
                "videoId": int(data["videoId"]),
            },
            wait_opcode=83,
        )
    except Exception as e:
        logger.warning(f"[video-sources] failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet:
        return jsonify({"sources": {}, "error": "timeout"})

    if packet["cmd"] != 256:
        return jsonify({"sources": {}, "error": f"cmd={packet['cmd']}"})

    if not isinstance(packet.get("payload"), dict):
        return jsonify({"sources": {}})

    mp4_keys = {
        "MP4_1080": "1080p",
        "MP4_720": "720p",
        "MP4_480": "480p",
        "MP4_360": "360p",
        "MP4_240": "240p",
        "MP4_144": "144p",
    }
    payload = packet["payload"]
    sources = {label: payload[key]
               for key, label in mp4_keys.items() if payload.get(key)}

    if not sources:
        hls = payload.get("HLS")
        if hls:
            sources["Авто (HLS)"] = hls
        external = payload.get("EXTERNAL")
        if external:
            sources["Источник"] = external

    return jsonify({"sources": sources})


@app.route("/api/web-app-init", methods=["POST"])
def web_app_init():
    """Получает signed URL мини-приложения (opcode 160, WEB_APP_INIT_DATA)."""
    data = request.get_json(force=True)
    bot_id = data.get("botId")
    if bot_id is None:
        return jsonify({"error": "botId обязателен"}), 400

    payload = {"botId": int(bot_id)}
    start_param = data.get("startParam")
    if start_param:
        payload["startParam"] = start_param
    chat_id = data.get("chatId")
    if chat_id is not None:
        payload["chatId"] = int(chat_id)

    logger.info(
        f"[web-app-init] botId={bot_id}, chatId={chat_id}, startParam={start_param!r}")

    try:
        packet = fetch_once(160, payload, wait_opcode=160, timeout=15)
    except Exception as e:
        logger.warning(f"[web-app-init] failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502

    if packet["cmd"] != 256:
        error_msg = packet.get("payload", {}).get(
            "localizedMessage", "Не удалось открыть мини-приложение")
        return jsonify({"error": error_msg}), 502

    url = packet.get("payload", {}).get("url") if isinstance(
        packet.get("payload"), dict) else None
    if not url:
        return jsonify({"error": "Сервер не вернул адрес приложения"}), 502

    return jsonify({"url": url})


@app.route("/api/external-callback", methods=["POST"])
def external_callback():
    """Завершение внешнего сценария мини-приложения (Цифровой ID и т.п.), как webAppModule.handleExternalCallback в Komet:
    opcode 105 {url} -> {botId, startParam} -> opcode 160 -> новый адрес мини-приложения."""
    from urllib.parse import urlparse, parse_qs
    data = request.get_json(force=True)
    cb_url = str(data.get("url") or "")
    try:
        qs = parse_qs(urlparse(cb_url).query)
    except Exception:
        qs = {}
    if qs.get("externalCallback") != ["1"]:
        return jsonify({"error": "Некорректный callback"}), 400

    logger.info("[external-callback] получен возврат из внешнего сценария")
    try:
        packet = fetch_once(105, {"url": cb_url}, wait_opcode=105, timeout=15)
    except Exception as e:
        logger.warning(f"[external-callback] failed: {e}")
        return jsonify({"error": str(e)}), 500
    if not packet or packet.get("cmd") != 256:
        return jsonify({"error": "Сервер не принял callback"}), 502

    def _find(v):
        if not isinstance(v, dict):
            return None
        if "botId" in v or "bot_id" in v:
            return v
        for k in ("data", "result", "response"):
            r = _find(v.get(k))
            if r:
                return r
        return None

    info = _find(packet.get("payload"))
    try:
        bot_id = int((info or {}).get("botId", (info or {}).get("bot_id")))
    except (TypeError, ValueError):
        bot_id = None
    if bot_id is None:
        return jsonify({"error": "Сервер не вернул данные для завершения входа"}), 502

    payload = {"botId": bot_id}
    start_param = (info or {}).get("startParam", (info or {}).get("start_param"))
    if start_param:
        payload["startParam"] = str(start_param)
    try:
        packet = fetch_once(160, payload, wait_opcode=160, timeout=15)
    except Exception as e:
        logger.warning(f"[external-callback] web-app-init failed: {e}")
        return jsonify({"error": str(e)}), 500
    pl = packet.get("payload") if packet else None
    url = pl.get("url") if isinstance(pl, dict) else None
    if not packet or packet.get("cmd") != 256 or not url:
        return jsonify({"error": "Сервер не вернул адрес приложения"}), 502
    return jsonify({"url": url})


@app.route("/api/link-info", methods=["POST"])
def link_info():
    """Разрешение публичной ссылки max.ru/<имя> (opcode 89 LINK_INFO, как LinkModule.resolve в Komet): контакт (бот) или диалог.
    Нужно, чтобы открыть мини-приложение бота по ссылке max.ru/<бот>?startapp, которую присылает само мини-приложение."""
    data = request.get_json(force=True)
    link = str(data.get("link") or "")
    if not re.match(r"^https://max\.ru/[A-Za-z0-9_.\-]{3,64}$", link):
        return jsonify({"error": "Некорректная ссылка"}), 400
    try:
        packet = fetch_once(89, {"link": link}, wait_opcode=89, timeout=15)
    except Exception as e:
        logger.warning(f"[link-info] failed: {e}")
        return jsonify({"error": str(e)}), 500
    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502
    payload = packet.get("payload")
    if packet.get("cmd") != 256 or not isinstance(payload, dict):
        msg = payload.get("localizedMessage") or payload.get("message") if isinstance(payload, dict) else None
        return jsonify({"error": msg or "Не удалось открыть ссылку"}), 502
    user = payload.get("user")
    contact = user.get("contact") if isinstance(user, dict) else None
    if isinstance(contact, dict) and isinstance(contact.get("id"), int):
        return jsonify({"contactId": contact["id"]})
    chat = payload.get("chat")
    if isinstance(chat, dict) and isinstance(chat.get("id"), int):
        return jsonify({"chatId": chat["id"], "chatType": chat.get("type")})
    return jsonify({"error": "Приложение по ссылке не найдено"}), 404


@app.route("/api/web-app-phone", methods=["POST"])
def web_app_phone():
    """Номер телефона для мини-приложения (opcode 106 PHONE_WEBAPP_SHARE, как в Komet: webAppModule.requestPhone).
    Вызывать ТОЛЬКО после явного подтверждения пользователя — ответ уходит стороннему приложению."""
    data = request.get_json(force=True)
    bot_id = data.get("botId")
    if bot_id is None:
        return jsonify({"error": "botId обязателен"}), 400

    logger.info(f"[web-app-phone] botId={bot_id}")
    try:
        packet = fetch_once(106, {"botId": int(bot_id)},
                            wait_opcode=106, timeout=15)
    except Exception as e:
        logger.warning(f"[web-app-phone] failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502
    payload = packet.get("payload")
    if packet.get("cmd") != 256 or not isinstance(payload, dict):
        return jsonify({"error": "Не удалось передать номер телефона"}), 502

    phone = payload.get("phone")
    phone_hash = payload.get("hash")
    auth_date = payload.get("authDate", payload.get("auth_date"))
    try:
        auth_date = int(auth_date)
    except (TypeError, ValueError):
        auth_date = 0
    if not phone or not phone_hash or not auth_date:
        return jsonify({"error": "Сервер не вернул номер телефона"}), 502
    return jsonify({"phone": str(phone), "hash": str(phone_hash),
                    "authDate": auth_date})


@app.route("/api/button-callback", methods=["POST"])
def button_callback():
    """Отправляет нажатие inline-кнопки боту (opcode 118, MSG_SEND_CALLBACK)."""
    data = request.get_json(force=True)
    chat_id = data.get("chatId")
    message_id = data.get("messageId")
    callback_id = data.get("callbackId")

    if chat_id is None or message_id is None or not callback_id:
        return jsonify({"error": "chatId, messageId и callbackId обязательны"}), 400

    payload = {
        "chatId": int(chat_id),
        "messageId": int(message_id),
        "callbackId": callback_id,
    }
    btn_payload = data.get("payload")
    if btn_payload is not None and btn_payload != "":
        payload["payload"] = btn_payload

    logger.info(
        f"[button-callback] chatId={chat_id}, messageId={message_id}, callbackId={callback_id!r}")

    try:
        packet = fetch_once(118, payload, wait_opcode=118, timeout=15)
    except Exception as e:
        logger.warning(f"[button-callback] failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502

    if packet["cmd"] != 256:
        error_msg = packet.get("payload", {}).get(
            "localizedMessage", "Не удалось отправить нажатие кнопки")
        return jsonify({"error": error_msg}), 502

    answer = packet.get("payload")
    if isinstance(answer, dict):
        return jsonify(answer)
    return jsonify({})


def _op_via_session(opcode, payload, timeout=12.0):
    """Запрос к MAX по уже открытой relay-сессии; если её нет — отдельная сессия (fetch_once)."""
    rc = _active_client_for_push.get("client")
    if rc is not None and getattr(rc, "_connected", False):
        try:
            p = rc.send_wait(opcode, dict(payload), timeout=timeout)
            if p and p.get("cmd") == 256:
                return p
        except Exception as e:
            logger.warning(f"[op {opcode}] relay-сессия: {e}")
    return fetch_once(opcode, dict(payload), wait_opcode=opcode, timeout=15)


@app.route("/api/ghost", methods=["GET", "POST"])
def api_ghost():
    """Чаты в режиме «призрак»: opcode 50 (CHAT_MARK, «прочитано») по ним не уходит в MAX."""
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        ids = data.get("chatIds") or []
        _GHOST_CHATS.clear()
        _GHOST_CHATS.update(str(x) for x in ids)
        if "all" in data:
            _GHOST_ALL[0] = bool(data.get("all"))
            if not _GHOST_ALL[0]:
                for k in [k for k in _GHOST_PENDING if k not in _GHOST_CHATS]:
                    _GHOST_PENDING.pop(k, None)
    return jsonify({"chatIds": sorted(_GHOST_CHATS), "all": _GHOST_ALL[0], "pending": len(_GHOST_PENDING)})


@app.route("/api/ghost/reveal", methods=["POST"])
def api_ghost_reveal():
    """Отправить в MAX отложенные отметки «прочитано» (Komet: revealAllLocalReads)."""
    client = _active_client_for_push.get("client")
    if client is None:
        return jsonify({"ok": False, "error": "нет активной сессии MAX"}), 503
    sent = 0
    for key in list(_GHOST_PENDING):
        pl = _GHOST_PENDING.pop(key, None)
        if pl is None:
            continue
        try:
            client.send(50, pl)
            sent += 1
        except Exception as e:
            logger.warning(f"[ghost] reveal chat {key}: {e}")
            _GHOST_PENDING[key] = pl
    return jsonify({"ok": True, "sent": sent, "pending": len(_GHOST_PENDING)})


# ============================================================
# Звонки (по Komet: lib/backend/modules/calls.dart, lib/core/calls/*)
# ============================================================
# Три слоя (см. AGENTS.md): сессия MAX (op 78/137 — здесь), сигнализация ws2
# (отдельный WebSocket — проксируем через /call-ws, браузер не умеет ставить
# User-Agent и не должен получать произвольный URL) и WebRTC (static/calls.js).
_CALL_CAPS = "3c02f"  # Ws2Config.defaultCapabilities в Komet
_CALL_SDK = "0.2.1.3"
_CALL_APP_KEY = "CGPGAGLGDIHBABABA"  # clientAppKey из CallsModule._internalParams
_CALL_WS_UA = "okhttp/4.12.0"
_CALL_WS_TTL = 3600
_CALL_WS = {}  # callKey -> {"url", "ts"}: прокси ходит только по адресам, которые выдал MAX
_call_ws_lock = threading.Lock()
_call_subs = set()  # очереди SSE-подписчиков /api/call/events
_call_subs_lock = threading.Lock()


def _call_internal_params() -> str:
    return json.dumps({
        "platform": "ANDROID",
        "sdkVersion": _CALL_SDK,
        "clientAppKey": _CALL_APP_KEY,
        "deviceId": get_or_create_device_id(),
        "protocolVersion": 5,
        "onlyAdminCanRecord": False,
        "isWaitForAdminEnabled": False,
        "hexCapability": _CALL_CAPS,
    }, separators=(",", ":"))


def _decode_vcp(vcp: str):
    """`<rawLen>:<base64(LZ4-блок(JSON))>` -> dict с параметрами звонка (ключи как в kolibri vcp.rs)."""
    try:
        sep = vcp.find(":")
        if sep <= 0:
            return None
        raw_len = int(vcp[:sep])
        if raw_len <= 0:
            return None
        comp = base64.b64decode(vcp[sep + 1:])
        raw = lz4.block.decompress(comp, uncompressed_size=raw_len)[:raw_len]
        obj = json.loads(raw.decode("utf-8"))
        if not isinstance(obj, dict) or not obj.get("tkn") or not obj.get("wse"):
            return None
    except Exception as e:
        logger.warning(f"[call] vcp не разобран: {e}")
        return None
    turn_urls = [u.strip() for u in str(obj.get("trne") or "").split(",") if u.strip()]
    ice = []
    if obj.get("stne"):
        ice.append({"urls": [obj["stne"]]})
    if turn_urls:
        s = {"urls": turn_urls}
        if obj.get("trnu"):
            s["username"] = obj["trnu"]
        if obj.get("trnp"):
            s["credential"] = obj["trnp"]
        ice.append(s)
    try:
        user_id = int(str(obj.get("trnu") or "").split(":")[-1])
    except ValueError:
        user_id = 0
    return {"token": obj["tkn"], "wsEndpoint": obj["wse"], "iceServers": ice,
            "userId": user_id, "isVideo": bool(obj.get("iv")), "expiresAt": obj.get("et")}


def _ws2_client_query() -> dict:
    return {"version": "5", "capabilities": _CALL_CAPS, "device": "Android/Unknown",
            "platform": "ANDROID", "clientType": "ONE_ME", "appVersion": f"sdk-{_CALL_SDK}",
            "osVersion": "34"}


def _ws2_url_from_vcp(params: dict, conversation_id: str) -> str:
    """Входящий звонок (Ws2Config.fromVcp): query собирается заново."""
    q = {"userId": str(params["userId"]), "token": params["token"], "conversationId": conversation_id}
    q.update(_ws2_client_query())
    return params["wsEndpoint"].split("?")[0] + "?" + urllib.parse.urlencode(q)


def _ws2_url_from_endpoint(endpoint: str) -> str:
    """Исходящий звонок / вход по ссылке (Ws2Config.fromEndpoint): токен уже в query endpoint.
    Без tgt=start сервер принимает сокет, но не поднимает разговор."""
    base = urllib.parse.urlsplit(endpoint)
    q = dict(urllib.parse.parse_qsl(base.query, keep_blank_values=True))
    q.update(_ws2_client_query())
    q["tgt"] = "start"
    return urllib.parse.urlunsplit((base.scheme, base.netloc, base.path, urllib.parse.urlencode(q), ""))


def _call_register_ws(url: str) -> str:
    key = uuid.uuid4().hex
    now = time.time()
    with _call_ws_lock:
        for k in [k for k, v in _CALL_WS.items() if now - v["ts"] > _CALL_WS_TTL]:
            _CALL_WS.pop(k, None)
        _CALL_WS[key] = {"url": url, "ts": now}
    return key


def _call_publish(event: dict):
    event = stringify_big_ints(event)
    with _call_subs_lock:
        subs = list(_call_subs)
    for q in subs:
        try:
            q.put_nowait(event)
        except queue.Full:
            pass


def _call_on_push(packet: dict):
    """Вызывается из recv_loop: 137 — входящий звонок (conversationId, callerId, vcp, type)."""
    opcode = packet.get("opcode")
    payload = packet.get("payload")
    if not isinstance(payload, dict):
        return
    if opcode == 137:
        conv = payload.get("conversationId")
        caller = payload.get("callerId")
        params = _decode_vcp(payload.get("vcp") or "") if payload.get("vcp") else None
        if not conv or caller is None or not params:
            logger.warning(f"[call] push 137 без conversationId/callerId/vcp: keys={list(payload.keys())}")
            return
        key = _call_register_ws(_ws2_url_from_vcp(params, str(conv)))
        _call_publish({"type": "incoming", "conversationId": conv, "callerId": caller, "callKey": key,
                       "userId": params["userId"], "iceServers": params["iceServers"],
                       "isVideo": payload.get("type") == "VIDEO" or params["isVideo"],
                       "country": payload.get("country"), "isContact": payload.get("isContact")})
    elif opcode == 128:
        # Эвристика (формат пуша отмены в Komet не нашли): запись звонка (вложение CALL) приходит,
        # когда звонок уже завершён, — звонящий отменил или сброшено. Фронт сам сверит с отправителем.
        msg = payload.get("message") if isinstance(payload.get("message"), dict) else payload
        for a in (msg.get("attaches") or []):
            if isinstance(a, dict) and a.get("_type") == "CALL":
                _call_publish({"type": "call_record", "sender": msg.get("sender"), "hangupType": a.get("hangupType")})
                break


def _call_parse_endpoint(payload: dict, keys):
    """Как CallsModule._parseCallerEndpoint: JSON-строка с endpoint и id.internal."""
    for k in keys:
        raw = payload.get(k)
        try:
            parsed = json.loads(raw) if isinstance(raw, str) else (raw if isinstance(raw, dict) else {})
        except ValueError:
            parsed = {}
        if isinstance(parsed, dict) and parsed.get("endpoint"):
            ident = parsed.get("id")
            internal = ident.get("internal") if isinstance(ident, dict) else None
            return parsed["endpoint"], int(internal or 0)
    return None, 0


def _call_op_error(packet):
    pl = (packet or {}).get("payload") or {}
    return pl.get("localizedMessage") or pl.get("message") or pl.get("error") or "Ошибка сервера"


@app.route("/api/call/start", methods=["POST"])
def api_call_start():
    """Исходящий звонок 1:1: opcode 78 (CallsModule.initiateCall)."""
    data = request.get_json(silent=True) or {}
    try:
        callee = int(data.get("calleeId"))
    except (TypeError, ValueError):
        return jsonify({"error": "calleeId не указан"}), 400
    is_video = bool(data.get("isVideo"))
    conv = str(uuid.uuid4())
    try:
        packet = _op_via_session(78, {"conversationId": conv, "calleeIds": [callee],
                                      "internalParams": _call_internal_params(), "isVideo": is_video})
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502
    if packet.get("cmd") != 256:
        return jsonify({"error": _call_op_error(packet)}), 502
    pl = packet.get("payload") or {}
    endpoint, calls_uid = _call_parse_endpoint(pl, ("internalCallerParams",))
    if not endpoint:
        logger.warning(f"[call] op 78: нет endpoint, keys={list(pl.keys())}")
        return jsonify({"error": "Сервер не вернул адрес звонка"}), 502
    return jsonify(stringify_big_ints({
        "conversationId": pl.get("conversationId") or conv, "callKey": _call_register_ws(_ws2_url_from_endpoint(endpoint)),
        "userId": calls_uid, "isVideo": is_video}))


@app.route("/api/call/events")
def api_call_events():
    """SSE: входящие звонки (push 137). Отдельно от /relay, чтобы работало в обоих интерфейсах."""
    q = queue.Queue(maxsize=50)
    with _call_subs_lock:
        _call_subs.add(q)

    def gen():
        try:
            yield "retry: 3000\n\n"
            while True:
                try:
                    yield f"data: {json.dumps(q.get(timeout=15), ensure_ascii=False)}\n\n"
                except queue.Empty:
                    yield ": ping\n\n"
        finally:
            with _call_subs_lock:
                _call_subs.discard(q)
    return Response(stream_with_context(gen()), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@sock.route("/call-ws")
def call_ws_proxy(ws):
    """Мост браузер <-> ws2. Адрес берётся из реестра по ключу (выдан /api/call/*, push 137)."""
    import simple_websocket  # приходит вместе с flask_sock
    key = request.args.get("k") or ""
    with _call_ws_lock:
        entry = _CALL_WS.get(key)
    if not entry:
        try:
            ws.close(reason=1008, message="unknown call key")
        except Exception:
            pass
        return
    try:
        up = simple_websocket.Client(entry["url"], headers={"User-Agent": _CALL_WS_UA},
                                     ssl_context=ssl.create_default_context())
    except Exception as e:
        logger.warning(f"[call] ws2 не подключился: {e}")
        try:
            ws.send(json.dumps({"type": "proxy-error", "error": str(e)}))
            ws.close(reason=1011, message="ws2 connect failed")
        except Exception:
            pass
        return
    stop = threading.Event()

    def _up_to_browser():
        try:
            while not stop.is_set():
                msg = up.receive(timeout=0.5)
                if msg is None:
                    continue
                if msg == "ping":  # keepalive ws2: текстовый кадр ping -> pong
                    up.send("pong")
                    continue
                ws.send(msg)
        except Exception as e:
            logger.info(f"[call] ws2 закрыт: {e}")
        finally:
            stop.set()

    t = threading.Thread(target=_up_to_browser, daemon=True)
    t.start()
    try:
        while not stop.is_set():
            msg = ws.receive(timeout=0.2)
            if msg is not None:
                up.send(msg)
    except Exception as e:
        logger.info(f"[call] браузер отключился: {e}")
    finally:
        stop.set()
        try:
            up.close()
        except Exception:
            pass


@app.route("/api/sessions", methods=["GET"])
def api_sessions():
    """Активные сеансы аккаунта (opcode 96, как SessionsModule в Komet)."""
    try:
        packet = _op_via_session(96, {})
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502
    pl = packet.get("payload") or {}
    if packet.get("cmd") != 256:
        return jsonify({"error": (pl.get("localizedMessage") or pl.get("message") or "Ошибка сервера")}), 502
    out = []
    for s in (pl.get("sessions") or []):
        if isinstance(s, dict):
            out.append({"id": s.get("id"), "client": s.get("client") or "", "location": s.get("location") or "",
                        "current": bool(s.get("current")), "time": s.get("time") or 0, "info": s.get("info") or ""})
    return jsonify(stringify_big_ints({"sessions": out}))


@app.route("/api/sessions/close", methods=["POST"])
def api_sessions_close():
    """Выйти на всех устройствах, кроме этого (opcode 97)."""
    try:
        packet = _op_via_session(97, {})
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502
    if packet.get("cmd") != 256:
        pl = packet.get("payload") or {}
        return jsonify({"error": (pl.get("localizedMessage") or pl.get("message") or "Ошибка сервера")}), 502
    return jsonify({"ok": True})


def _to_int_id(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return v


@app.route("/api/photo-refresh", methods=["POST"])
def api_photo_refresh():
    """Свежие ссылки на фото из сообщений (opcode 203, PHOTO_URL_REFRESH в MAX 26.19.2).

    Тело: {"items": [{"chatId": .., "messageId": .., "photoIds": [..]}, ...]}.
    Ответ сервера — {"media": [attach, ...]} с обновлёнными URL (формат взят из APK,
    в Komet этого опкода нет).
    """
    data = request.get_json(silent=True) or {}
    items = []
    for it in (data.get("items") or []):
        if not isinstance(it, dict):
            continue
        ids = [_to_int_id(x) for x in (it.get("photoIds") or [])]
        if not ids or it.get("chatId") is None or it.get("messageId") is None:
            continue
        items.append({"chatId": _to_int_id(it["chatId"]), "messageId": _to_int_id(it["messageId"]),
                      "photoIds": ids})
    if not items:
        return jsonify({"error": "items пуст"}), 400
    try:
        packet = _op_via_session(203, {"media": items})
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502
    pl = packet.get("payload") or {}
    if packet.get("cmd") != 256:
        return jsonify({"error": (pl.get("localizedMessage") or pl.get("message") or "Ошибка сервера")}), 502
    return jsonify(stringify_big_ints({"media": pl.get("media") or []}))


_file_url_lock = threading.Lock()
_file_url_cache = {}   # (fileId, chatId, messageId) -> (время, url)


@app.route("/api/file-url", methods=["POST"])
def get_file_url():
    """Параллельные запросы одной и той же ссылки (Web K качает файл десятками кусков разом) выполняются по очереди и после первого берутся из
    короткого кеша: раньше каждый такой запрос уходил в fetch_once и открывал НОВУЮ сессию с сохранённым токеном — MAX обрывал рабочую."""
    data = request.get_json(force=True, silent=True) or {}
    try:
        key = (int(data.get("fileId")), int(data.get("chatId")), int(data.get("messageId")))
    except Exception:
        return _get_file_url_uncached()   # некорректный запрос — пусть ответит прежний код (400)
    with _file_url_lock:
        hit = _file_url_cache.get(key)
        if hit and time.time() - hit[0] < 20:
            return jsonify({"url": hit[1]})
        resp = _get_file_url_uncached()
        try:
            r = resp[0] if isinstance(resp, tuple) else resp
            code = resp[1] if isinstance(resp, tuple) else r.status_code
            url = (r.get_json(silent=True) or {}).get("url") if code == 200 else None
            if url:
                if len(_file_url_cache) > 200:
                    _file_url_cache.clear()
                _file_url_cache[key] = (time.time(), url)
        except Exception:
            pass
        return resp


def _get_file_url_uncached():
    """Актуальная (подписанная, со сроком действия) ссылка на файл-вложение.
    Собрать её на клиенте из token нельзя — не хватает r=/expires=, сервер сам
    выдаёт готовый URL по fileId/chatId/messageId через opcode 88."""
    data = request.get_json(force=True)
    file_id = data.get("fileId")
    chat_id = data.get("chatId")
    message_id = data.get("messageId")

    if file_id is None or chat_id is None or message_id is None:
        return jsonify({"error": "fileId, chatId и messageId обязательны"}), 400

    payload = {
        "fileId": int(file_id),
        "chatId": int(chat_id),
        "messageId": int(message_id),
    }

    packet = None
    _rc = _active_client_for_push.get("client")
    if _rc is not None and getattr(_rc, "_connected", False):
        try:
            packet = _rc.send_wait(88, dict(payload), timeout=10.0)
            if packet and packet.get("cmd") != 256:
                logger.info(f"[file-url] relay-сессия ответила ошибкой: {packet.get('payload')!r} — пробую fetch_once")
                packet = None
        except Exception as e:
            logger.warning(f"[file-url] relay-сессия: {e}")
            packet = None
    if packet is None:
        try:
            packet = fetch_once(88, payload, wait_opcode=88, timeout=15)
        except Exception as e:
            logger.warning(f"[file-url] failed: {e}")
            return jsonify({"error": str(e)}), 500

    if not packet:
        return jsonify({"error": "Нет ответа от сервера"}), 502

    if packet["cmd"] != 256:
        error_msg = packet.get("payload", {}).get(
            "localizedMessage", "Не удалось получить ссылку на файл")
        return jsonify({"error": error_msg}), 502

    url = packet.get("payload", {}).get("url") if isinstance(
        packet.get("payload"), dict) else None
    if not url:
        return jsonify({"error": "Сервер не вернул ссылку на файл"}), 502

    return jsonify({"url": url})


@app.route("/api/download", methods=["POST"])
def download_file():
    data = request.get_json(force=True)
    url = data.get("url")
    token = data.get("token")
    filename = data.get("filename") or "file"
    if not url or not token:
        return "", 400

    try:
        packet = fetch_once(88, {"url": url, "token": token}, wait_opcode=88)
    except Exception as e:
        logger.warning(f"[download] failed: {e}")
        return "", 500

    if not packet or packet["cmd"] != 256 or not isinstance(packet.get("payload"), dict):
        return "", 502

    content = packet["payload"].get("content")
    if not isinstance(content, str):
        return "", 502

    try:
        raw_bytes = bytes.fromhex(content)
    except ValueError:
        raw_bytes = content.encode("utf-8", errors="ignore")

    return Response(
        raw_bytes,
        mimetype="application/octet-stream",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.route("/api/upload-file", methods=["POST"])
def upload_file():
    """Загружает произвольный файл (opcode 87, FILE_UPLOAD).

    Ожидает multipart/form-data с полем "file". Возвращает fileId/token —
    их нужно вставить в attaches сообщения как
    {"_type": "FILE", "token": token} и отправить через /relay (opcode 64),
    как обычное текстовое сообщение.
    """
    f = request.files.get("file")
    if f is None:
        return jsonify({"error": "Файл не передан"}), 400

    filename = f.filename or "file"
    data = f.read()
    total = len(data)
    if total == 0:
        return jsonify({"error": "Пустой файл"}), 400

    try:
        packet = fetch_once(87, {"count": 1}, wait_opcode=87, timeout=20)
    except Exception as e:
        logger.warning(f"[upload-file] fileUpload request failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet or packet["cmd"] != 256:
        error_msg = packet.get("payload", {}).get(
            "localizedMessage", "Не удалось получить ссылку для загрузки") if packet else "Нет ответа от сервера"
        return jsonify({"error": error_msg}), 502

    info_list = (packet.get("payload") or {}).get("info") or []
    if not info_list:
        return jsonify({"error": "Сервер не вернул данные для загрузки"}), 502

    info = info_list[0]
    upload_url = info.get("url")
    file_id = info.get("fileId")
    token = info.get("token")
    if not upload_url:
        return jsonify({"error": "Сервер не вернул URL загрузки"}), 502

    try:
        req = urllib.request.Request(
            upload_url,
            data=data,
            method="POST",
            headers={
                "Content-Type": "application/x-binary; charset=x-user-defined",
                "Content-Disposition": f'attachment; filename="{filename}"',
                "Content-Range": f"bytes 0-{total - 1}/{total}",
                "Content-Length": str(total),
                "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-S911B)",
            },
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            status = resp.status
    except urllib.error.HTTPError as e:
        logger.warning(f"[upload-file] upload HTTP error: {e}")
        return jsonify({"error": f"Ошибка загрузки: HTTP {e.code}"}), 502
    except Exception as e:
        logger.warning(f"[upload-file] upload failed: {e}")
        return jsonify({"error": str(e)}), 502

    if status != 200:
        return jsonify({"error": f"Ошибка загрузки: HTTP {status}"}), 502

    logger.info(
        f"[upload-file] Uploaded {filename} ({total} bytes), fileId={file_id}")
    return jsonify({
        "success": True,
        "fileId": file_id,
        "token": token,
        "name": filename,
        "size": total,
    })


@app.route("/api/upload-photo", methods=["POST"])
def upload_photo():
    """Загружает фото (opcode 80, PHOTO_UPLOAD).

    Ожидает multipart/form-data с полем "file". Возвращает photoToken —
    его нужно вставить в attaches сообщения как
    {"_type": "PHOTO", "photoToken": token} и отправить через /relay
    (opcode 64), как обычное текстовое сообщение.

    Опциональное поле формы "type" — тип загрузки, как в Komet
    MessagesModule.requestPhotoUploadUrl(type: ...). Для обычных фото в
    чате не передаётся (сервер использует значение по умолчанию), но для
    историй Komet явно шлёт type=1 (см. story_composer_screen.dart,
    _publishPhoto). Токен, полученный БЕЗ этого поля, предназначен для
    обычных сообщений и может не подойти для storiesSend — историю с фото,
    загруженным через этот путь без type=1, сервер мог принимать
    (200 OK), но сама история либо не публиковалась, либо была битой.

    Опциональное поле формы "profile" ("1"/"true") — для аватара СВОЕГО
    профиля Komet шлёт отдельный флаг {count:1, profile:true} вместо
    "type" (см. ProfileModule.getAvatarUploadUrl).
    """
    f = request.files.get("file")
    if f is None:
        return jsonify({"error": "Файл не передан"}), 400

    filename = f.filename or "photo.jpg"
    data = f.read()
    if not data:
        return jsonify({"error": "Пустой файл"}), 400

    upload_payload = {"count": 1}
    upload_type = request.form.get("type")
    if upload_type is not None and upload_type != "":
        try:
            upload_payload["type"] = int(upload_type)
        except ValueError:
            pass
    if request.form.get("profile") in ("1", "true", "True"):
        upload_payload["profile"] = True

    try:
        packet = fetch_once(80, upload_payload, wait_opcode=80, timeout=20)
    except Exception as e:
        logger.warning(f"[upload-photo] photoUpload request failed: {e}")
        return jsonify({"error": str(e)}), 500

    if not packet or packet["cmd"] != 256:
        error_msg = packet.get("payload", {}).get(
            "localizedMessage", "Не удалось получить ссылку для загрузки фото") if packet else "Нет ответа от сервера"
        return jsonify({"error": error_msg}), 502

    upload_url = (packet.get("payload") or {}).get("url")
    if not upload_url:
        return jsonify({"error": "Сервер не вернул URL загрузки фото"}), 502

    boundary = f"----MaxClientBoundary{uuid.uuid4().hex}"
    content_type = _mime_for_filename(filename)
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    ).encode("utf-8") + data + f"\r\n--{boundary}--\r\n".encode("utf-8")

    resp_body = ""
    try:
        req = urllib.request.Request(
            upload_url,
            data=body,
            method="POST",
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Content-Length": str(len(body)),
                "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-S911B)",
            },
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            status = resp.status
            resp_body = resp.read().decode("utf-8", errors="ignore")
    except urllib.error.HTTPError as e:
        try:
            resp_body = e.read().decode("utf-8", errors="ignore")
        except Exception:
            pass
        logger.warning(
            f"[upload-photo] upload HTTP error: {e}, body={resp_body[:200]}")
        return jsonify({"error": f"Ошибка загрузки: HTTP {e.code}"}), 502
    except Exception as e:
        logger.warning(f"[upload-photo] upload failed: {e}")
        return jsonify({"error": str(e)}), 502

    if status != 200:
        return jsonify({"error": f"Ошибка загрузки: HTTP {status}"}), 502

    photo_token = None
    try:
        parsed = json.loads(resp_body)
        if isinstance(parsed, dict):
            photos = parsed.get("photos")
            if isinstance(photos, dict):
                for v in photos.values():
                    if isinstance(v, dict) and v.get("token"):
                        photo_token = v["token"]
                        break
            if not photo_token:
                photo_token = parsed.get("photoToken")
    except Exception as e:
        logger.warning(
            f"[upload-photo] failed to parse response: {e}, body={resp_body[:200]}")

    if not photo_token:
        return jsonify({"error": "Сервер не вернул photoToken"}), 502

    logger.info(f"[upload-photo] Uploaded {filename} ({len(data)} bytes)")
    return jsonify({"success": True, "photoToken": photo_token, "name": filename})


def _connect_with_timeout(client: "MaxClient", existing_token, timeout: float):
    """Подключается к серверу MAX в отдельном потоке с жёстким таймаутом.

    socket.create_connection(timeout=...) ограничивает только сам TCP-connect,
    а не DNS-резолвинг перед ним — если интернета вообще нет, getaddrinfo()
    иногда всё равно виснет намного дольше. Поэтому запускаем connect() в
    отдельном потоке и не ждём его дольше timeout секунд: если не успел —
    считаем, что сети нет, и отдаём управление обратно (сам поток-неудачник
    просто умрёт демоном, когда/если ОС всё-таки вернёт ошибку).
    """
    result = {}

    def _worker():
        try:
            client.connect(existing_token=existing_token)
            result["ok"] = True
        except Exception as e:
            result["error"] = e

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    t.join(timeout)
    if t.is_alive():
        raise TimeoutError(
            "Нет ответа от сервера — проверьте подключение к интернету")
    if "error" in result:
        raise result["error"]


@sock.route("/relay")
def relay(ws):
    try:
        _acct_tls.n = int(request.args.get("acc") or request.args.get("account") or 1)
    except Exception:
        _acct_tls.n = 1
    try:
        return _relay_impl(ws)
    finally:
        _acct_tls.n = None


def _relay_impl(ws):
    saved_token = get_saved_auth_token()
    client = MaxClient()
    client._acct = _cur_acct()
    out_queue = queue.Queue()
    stop_event = threading.Event()

    try:
        _connect_with_timeout(client, saved_token, CONNECT_TIMEOUT)
    except Exception as e:
        ws.send(json.dumps(
            {"error": "Connection failed", "details": str(e), "offline": True}))
        # Явно закрываем WS корректным close-фреймом вместо того, чтобы
        # просто return'ить и полагаться на implicit-закрытие в flask-sock —
        # так браузер получает чистый close вместо "Invalid frame header".
        try:
            ws.close(reason=1000, message="offline")
        except Exception:
            pass
        return

    t = threading.Thread(target=recv_loop, args=(
        client, out_queue, stop_event), daemon=True)
    t.start()

    ws.send(json.dumps(
        {"type": "connected", "message": "Connected to MAX server"}))

    if saved_token:
        ws.send(json.dumps({
            "type": "session_restored",
            "message": "Используется сохранённая сессия"
        }))
        logger.info("[relay] Session restored with saved token")
    else:
        logger.info("[relay] New session, no saved token")
        ws.send(json.dumps({
            "type": "auth_required",
            "message": "Требуется авторизация"
        }))

    _active_client_for_push["client"] = client
    try:
        while True:
            try:
                while True:
                    packet = out_queue.get_nowait()
                    ws.send(json.dumps(stringify_big_ints(packet)))
            except queue.Empty:
                pass

            msg = ws.receive(timeout=0.02)  # было 0.2: каждый ответ MAX ждал до 200 мс на опросе очереди
            if msg is None:
                continue

            req = json.loads(msg)
            opcode = req.get("opcode")
            payload = numify_big_int_strings(req.get("payload", {}))

            # Поля, которые JS передаёт как base64-строки (чтобы пройти через
            # JSON), но сервер MAX ожидает как бинарные данные (msgpack bin-тип).
            # Клиент помечает такие поля в служебном ключе __binary__ (список
            # имён), bridge декодирует их перед msgpack-сериализацией.
            def _decode_binary_fields(obj, fields):
                if not isinstance(obj, dict) or not fields:
                    return
                for key in fields:
                    if key in obj and isinstance(obj[key], str):
                        try:
                            obj[key] = base64.b64decode(obj[key])
                        except Exception:
                            pass
            binary_fields = payload.pop("__binary__", None)
            if binary_fields:
                _decode_binary_fields(payload, binary_fields)
            # Рекурсивно обрабатываем attaches внутри message
            msg_obj = payload.get("message", {})
            if isinstance(msg_obj, dict):
                for attach in msg_obj.get("attaches", []):
                    if isinstance(attach, dict):
                        af = attach.pop("__binary__", None)
                        if af:
                            _decode_binary_fields(attach, af)

            if "token" not in payload:
                current_token = get_saved_auth_token()
                if current_token:
                    payload["token"] = current_token

            if opcode == 0:
                ws.send(json.dumps({"opcode": 0, "payload": {"pong": True}}))
                continue

            if opcode == 50 and (_GHOST_ALL[0] or str(payload.get("chatId")) in _GHOST_CHATS):
                if isinstance(payload.get("messageId"), int):
                    _gk = str(payload.get("chatId"))
                    _gp = _GHOST_PENDING.get(_gk)
                    if _gp is None or int(payload.get("mark") or 0) >= int(_gp.get("mark") or 0):
                        _GHOST_PENDING[_gk] = dict(payload)
                _ghost_seq[0] += 1
                ws.send(json.dumps({"_seqAck": True, "opcode": 50, "seq": _ghost_seq[0]}))
                ws.send(json.dumps({"ver": 11, "cmd": 256, "seq": _ghost_seq[0], "opcode": 50, "payload": {}}))
                continue

            # Anti read (Komet 0.5.24): прочитанное хранится локально, отметка уходит в MAX
            # только после действия пользователя — отправки сообщения (64) или реакции (178).
            if opcode in (64, 178) and _GHOST_PENDING:
                _gp = _GHOST_PENDING.pop(str(payload.get("chatId")), None)
                if _gp is not None:
                    try:
                        client.send(50, _gp)
                    except Exception as e:
                        logger.warning(f"[ghost] reveal after action: {e}")
                        _GHOST_PENDING[str(payload.get("chatId"))] = _gp

            # opcode 50 = chatMark (READ_MESSAGE и т.п.). Клиент теперь сам
            # подменяет temp_... id на ближайший подтверждённый перед
            # отправкой, но это подстраховка на стороне бриджа: если
            # messageId всё же не число (например старая версия клиента
            # или гонка состояний), сервер MAX либо отклонит такой пакет,
            # либо молча его проигнорирует — а клиент при этом уже считает
            # чат прочитанным локально. Поэтому не форвардим такой запрос
            # вообще и явно логируем это, чтобы баг было видно в логах
            # бриджа, а не терялся молча где-то в протоколе MAX.
            if opcode == 50:
                msg_id = payload.get("messageId")
                if msg_id is not None and not isinstance(msg_id, int):
                    logger.warning(
                        f"[relay] Skipped chatMark: non-numeric messageId "
                        f"{msg_id!r} (chatId={payload.get('chatId')}) — "
                        f"похоже на непорезолвленный temp_ id"
                    )
                    continue

            if opcode is not None:
                if _fetch_once_active.is_set():
                    # Раньше опкод молча выбрасывался (без _seqAck) — фронт ловил
                    # "no ack"/timeout, например на sync (opcode 19) при старте.
                    # Теперь ждём окончания fetch_once (до 10 с), продолжая
                    # отдавать накопившиеся пакеты, и только потом шлём.
                    _w0 = time.time()
                    # 4 с, а не 10: фронт ждёт ack 8 с и при тишине рвёт WS (новая сессия MAX
                    # → цепочка переподключений). И не выбрасываем опкод молча — шлём всё равно.
                    while _fetch_once_active.is_set() and time.time() - _w0 < 4:
                        try:
                            while True:
                                ws.send(json.dumps(stringify_big_ints(out_queue.get_nowait())))
                        except queue.Empty:
                            pass
                        time.sleep(0.05)
                    if _fetch_once_active.is_set():
                        logger.warning(f"[relay] opcode={opcode}: fetch_once active >4s, шлём без ожидания")
                    else:
                        logger.info(f"[relay] opcode={opcode} задержан на {time.time() - _w0:.1f}с (fetch_once)")
                _sent_seq = client.send(opcode, payload)
                if opcode in (19, 272):
                    logger.info(f"[relay] -> opcode={opcode} seq={_sent_seq}")
                # Подтверждаем фронту, каким seq ушёл именно ЭТОТ запрос —
                # у ответа сервера (chatHistory/opcode 49 и т.п.) в payload
                # НЕТ chatId, сопоставить с запросом можно только по seq
                # (см. Komet: Api.sendRequest коррелирует так же). Без этого
                # при быстром переключении между чатами опоздавший ответ на
                # ПРЕДЫДУЩИЙ чат рендерился в уже открытый следующий — или
                # наоборот, ответ для нового чата терялся в этой путанице.
                ws.send(json.dumps({"_seqAck": True, "opcode": opcode, "seq": _sent_seq}))

    except Exception as e:
        logger.info(f"Connection closed: {e}")
    finally:
        if _active_client_for_push.get("client") is client:
            _active_client_for_push["client"] = None
        stop_event.set()
        client.close()


def recv_loop(client: MaxClient, out_queue: queue.Queue, stop_event: threading.Event):
    _acct_tls.n = getattr(client, "_acct", None)
    while not stop_event.is_set():
        try:
            packet = client.recv_packet()
        except socket.timeout:
            continue
        except (ConnectionError, OSError) as e:
            logger.warning(f"recv_loop stopped: {e}")
            break

        # Всё, что ниже — обработка уже полученного пакета (логирование,
        # разбор токенов авторизации и т.п.). Раньше это не было защищено:
        # одно неожиданное поле в ответе сервера (KeyError/TypeError и т.п.)
        # убивало recv_loop насмерть без единого сообщения об ошибке — WS
        # переставал получать что-либо, а приложение выглядело "зависшим".
        # Теперь любая ошибка здесь просто логируется, пакет пропускается,
        # а цикл приёма продолжает работать дальше.
        try:
            cmd_status = "OK" if packet["cmd"] == 256 else "ERROR" if packet["cmd"] == 768 else str(
                packet["cmd"])
            logger.info(
                f"RECEIVED: opcode={packet['opcode']}, cmd={packet['cmd']} ({cmd_status})")
            if packet["cmd"] == 768:
                logger.info(f"  error payload: {packet.get('payload')!r}")
            if packet["cmd"] == 256 and packet["opcode"] in (46, 60, 89):
                logger.info(
                    f"  payload: {json.dumps(packet.get('payload'), ensure_ascii=False, indent=2)}")

            # Обработка ошибки авторизации (токен стираем только при надёжном признаке — см. auth_failure_is_final)
            if packet["opcode"] == 19 and packet["cmd"] == 256:
                _AUTH_WEAK.clear()
            if packet["opcode"] == 19 and packet["cmd"] == 768:
                if auth_failure_is_final(packet.get("payload")):
                    logger.warning("[session] Auth token expired or invalid")
                    clear_auth_token()
                    packet["_auth_error"] = True

            # Сохраняем токен при успешной аутентификации (opcode 18)
            if packet["opcode"] == 18 and packet["cmd"] == 256 and packet.get("payload"):
                payload = packet["payload"]

                # Проверяем, есть ли passwordChallenge (значит пароль еще нужен)
                if payload.get("passwordChallenge"):
                    logger.info("[session] Server requests password")
                    # Не сохраняем токен, передаем challenge клиенту
                else:
                    # Сохраняем токен
                    token_attrs = payload.get("tokenAttrs")
                    if token_attrs and "LOGIN" in token_attrs:
                        new_token = token_attrs["LOGIN"]["token"]
                        save_auth_token(new_token)
                        logger.info(
                            f"[session] Auth token saved: {new_token[:20]}...")
                    else:
                        auth_token = payload.get(
                            "authToken") or payload.get("token")
                        if auth_token:
                            save_auth_token(auth_token)
                            logger.info(
                                f"[session] Auth token saved from alt field: {auth_token[:20]}...")
                # Проверяем tokenAttrs
                token_attrs = payload.get("tokenAttrs")
                if token_attrs and "LOGIN" in token_attrs:
                    new_token = token_attrs["LOGIN"].get("token")
                    if new_token:
                        save_auth_token(new_token)
                        logger.info(
                            f"[session] Auth token saved: {new_token[:20]}...")

                # Проверяем другие поля
                auth_token = payload.get("authToken") or payload.get("token")
                if auth_token and not token_attrs:
                    save_auth_token(auth_token)
                    logger.info(
                        f"[session] Auth token saved from alt field: {auth_token[:20]}...")

            # Логин подтверждён сервером — это тот момент, когда настоящий
            # клиент (см. Komet: PushService.onLoginSuccess) перерегистрирует
            # FCM-токен. Делаем то же самое: сервер MAX сам пришлёт push
            # через FCM на зарегистрированный токен, даже когда приложение
            # полностью закрыто — никакого отдельного фонового соединения
            # для этого не нужно.
            if packet["opcode"] == 19 and packet["cmd"] == 256:
                register_fcm_push_token(client)

            _w = client._waiters.get(packet.get("seq"))
            if _w and _w[2] == packet.get("opcode"):
                client._waiters.pop(packet.get("seq"), None)
                _w[1]["p"] = packet
                _w[0].set()
                continue
            if packet["opcode"] in (137, 128):
                _call_on_push(packet)
            out_queue.put(packet)
            maybe_push_notify(packet)
        except Exception as e:
            logger.error(
                f"[recv_loop] Ошибка обработки пакета "
                f"(opcode={packet.get('opcode') if isinstance(packet, dict) else '?'}): {e}\n"
                f"{traceback.format_exc()}")
            print(f"[recv_loop] Ошибка обработки пакета: {e}", file=sys.stderr)
            continue


# ============================================================
# Web Push уведомления (без Firebase, стандартный Web Push API)
# ============================================================
# Для работы нужно:
#   pip install pywebpush
# VAPID-ключи генерируются один раз (уже сгенерированы ниже).
# Браузер подписывается через /api/push/subscribe, bridge сам
# рассылает push'и при получении входящих сообщений.

# ВАЖНО: раньше здесь был зашит реальный приватный ключ как значение по
# умолчанию — он попал в публичный репозиторий на GitHub и должен считаться
# скомпрометированным. Сгенерируй новую пару (см. комментарий ниже) и больше
# никогда не держи приватный ключ в коде — только в переменных окружения,
# которые не коммитятся (.env и т.п., добавь в .gitignore).
#   Сгенерировать новую пару: python3 -c "from py_vapid import Vapid02; v=Vapid02(); v.generate_keys(); print(v.private_pem().decode()); print(v.public_key.public_bytes(...))"
#   либо: npx web-push generate-vapid-keys
VAPID_PRIVATE_KEY = os.getenv("VAPID_PRIVATE_KEY", "")
VAPID_PUBLIC_KEY = os.getenv("VAPID_PUBLIC_KEY", "")
if not VAPID_PRIVATE_KEY or not VAPID_PUBLIC_KEY:
    logger.warning(
        "[push] VAPID_PRIVATE_KEY/VAPID_PUBLIC_KEY не заданы в окружении — "
        "push-уведомления работать не будут, пока не сгенерируешь новую пару "
        "и не пропишешь её в переменных окружения (старая, бывшая в коде, "
        "считается слитой)."
    )

VAPID_CLAIMS = {"sub": os.getenv("VAPID_MAILTO", "mailto:admin@example.com")}

# Хранилище подписок в памяти (и в файле рядом с bridge.py для персистентности).
_PUSH_SUB_FILE = os.path.join(os.path.dirname(__file__), "push_subscriptions.json")
_push_subscriptions = []  # список dict-объектов подписок

def _load_push_subscriptions():
    global _push_subscriptions
    try:
        if os.path.exists(_PUSH_SUB_FILE):
            with open(_PUSH_SUB_FILE, "r") as f:
                _push_subscriptions = json.load(f)
            logger.info(f"[push] Загружено {len(_push_subscriptions)} подписок из файла")
    except Exception as e:
        logger.warning(f"[push] Не удалось загрузить подписки: {e}")

def _save_push_subscriptions():
    try:
        with open(_PUSH_SUB_FILE, "w") as f:
            json.dump(_push_subscriptions, f)
    except Exception as e:
        logger.warning(f"[push] Не удалось сохранить подписки: {e}")

_load_push_subscriptions()

def _send_web_push(subscription_info, data):
    """Отправляет одно Web Push уведомление; возвращает True при успехе."""
    try:
        from pywebpush import webpush, WebPushException
        webpush(
            subscription_info=subscription_info,
            data=json.dumps(data, ensure_ascii=False),
            vapid_private_key=VAPID_PRIVATE_KEY,
            vapid_claims=VAPID_CLAIMS,
        )
        return True
    except Exception as e:
        logger.warning(f"[push] Ошибка отправки push: {e}")
        return False

def _broadcast_push(data):
    """Рассылает push всем подписчикам; удаляет протухшие подписки."""
    global _push_subscriptions
    try:
        from pywebpush import WebPushException
    except ImportError:
        logger.warning("[push] pywebpush не установлен, push не отправлен")
        return
    alive = []
    for sub in list(_push_subscriptions):
        ok = _send_web_push(sub, data)
        if ok:
            alive.append(sub)
        else:
            logger.info(f"[push] Удалена протухшая подписка: {sub.get('endpoint','?')[:60]}")
    if len(alive) != len(_push_subscriptions):
        _push_subscriptions = alive
        _save_push_subscriptions()


# Флаг "клиентом сейчас пользуются" (interactive). В протоколе MAX он идёт в
# логине (опкод 19) и в пинге (опкод 1, payload {"interactive": bool} — формат
# подтверждён по классу запроса в официальном APK и по Komet, где
# interactive=false это "режим призрака": сессия жива, но присутствие оффлайн).
# Предположение (не доказано): сервер не шлёт push, пока считает сессию
# интерактивной/онлайн — а после закрытия UI процесс с bridge.py ещё долго
# живёт с открытым соединением и interactive=true, так что push "не нужен".
# Поэтому при уходе приложения в фон переключаем в false, при возврате — true.
_client_interactive = {"value": True}


@app.route("/api/session/interactive", methods=["POST"])
def session_interactive():
    data = request.get_json(force=True, silent=True) or {}
    flag = bool(data.get("interactive", True))
    _client_interactive["value"] = flag
    client = _active_client_for_push.get("client")
    sent = False
    if client is not None:
        try:
            client.send(1, {"interactive": flag})
            sent = True
            logger.info(f"[push] ping interactive={flag} отправлен (opcode 1)")
        except Exception as e:
            logger.warning(f"[push] не удалось отправить ping interactive={flag}: {e}")
    else:
        logger.info(f"[push] interactive={flag} запомнен, активной сессии нет")
    return jsonify({"ok": True, "interactive": flag, "sent": sent})


@app.route("/api/debug/pylog")
def debug_pylog():
    """Последние строки лога bridge.py (включая [push]...) — чтобы их можно
    было увидеть внутри APK, где нет терминала. Смотри в приложении:
    Настройки → Дебаг-дамп."""
    with _PY_LOG_LOCK:
        lines = list(_PY_LOG_BUFFER)
    return jsonify({"lines": lines})


@app.route("/api/notif-reply", methods=["POST"])
def notif_reply():
    """Быстрый ответ из системного уведомления (RemoteInput в FcmService/ReplyReceiver):
    {chatId, text} -> opcode 64 (отправка сообщения) через одноразовое соединение."""
    data = request.get_json(silent=True) or {}
    text = str(data.get("text") or "").strip()
    try:
        chat_id = int(data.get("chatId"))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "bad_chat_id"}), 400
    if not text:
        return jsonify({"ok": False, "error": "empty_text"}), 400
    payload = {"chatId": chat_id,
               "message": {"text": text, "cid": int(time.time() * 1000)},
               "notify": True}
    try:
        packet = fetch_once(64, payload, 64, timeout=20.0)
    except Exception as e:
        logger.warning(f"[notif-reply] failed: {e}")
        return jsonify({"ok": False, "error": "send_failed"}), 502
    ok = bool(packet) and packet.get("cmd") != 768
    logger.info(f"[notif-reply] chat={chat_id} ok={ok}")
    return jsonify({"ok": ok}), (200 if ok else 502)


@app.route("/api/push/register-fcm-token", methods=["POST"])
def push_register_fcm_token():
    """Принимает настоящий FCM device-токен от Android-приложения
    (нативно, из FirebaseMessagingService.onNewToken). Сразу регистрирует
    на сервере MAX, если сессия прямо сейчас онлайн; если офлайн —
    зарегистрируется автоматически при следующем успешном логине
    (см. recv_loop, opcode 19)."""
    data = request.get_json(force=True) or {}
    token = data.get("token", "")
    if not token:
        return jsonify({"error": "no token"}), 400
    save_fcm_token(token)
    client = _active_client_for_push.get("client")
    if client is not None:
        register_fcm_push_token(client)
    return jsonify({"ok": True})


@app.route("/api/push/vapid-public-key")
def push_vapid_public_key():
    """Отдаёт VAPID public key браузеру для подписки."""
    return jsonify({"publicKey": VAPID_PUBLIC_KEY})


@app.route("/api/push/subscribe", methods=["POST"])
def push_subscribe():
    """Сохраняет Push-подписку от браузера."""
    global _push_subscriptions
    sub = request.get_json(force=True)
    if not sub or not sub.get("endpoint"):
        return jsonify({"error": "invalid subscription"}), 400
    # Не дублируем одну и ту же подписку
    endpoints = {s.get("endpoint") for s in _push_subscriptions}
    if sub["endpoint"] not in endpoints:
        _push_subscriptions.append(sub)
        _save_push_subscriptions()
        logger.info(f"[push] Новая подписка: {sub['endpoint'][:60]}")
    return jsonify({"ok": True})


@app.route("/api/push/unsubscribe", methods=["POST"])
def push_unsubscribe():
    """Удаляет Push-подписку (при отзыве разрешения или выходе)."""
    global _push_subscriptions
    data = request.get_json(force=True) or {}
    endpoint = data.get("endpoint", "")
    before = len(_push_subscriptions)
    _push_subscriptions = [s for s in _push_subscriptions if s.get("endpoint") != endpoint]
    if len(_push_subscriptions) != before:
        _save_push_subscriptions()
    return jsonify({"ok": True})


@app.route("/api/push/test", methods=["POST"])
def push_test():
    """Отправляет тестовое уведомление всем подписчикам (для проверки)."""
    _broadcast_push({"title": "MAX", "body": "Тест push-уведомлений работает!"})
    return jsonify({"ok": True, "subscribers": len(_push_subscriptions)})


@app.route("/sw.js")
def service_worker():
    """Отдаёт Service Worker с правильным MIME-типом и без кэша."""
    resp = send_from_directory(os.path.dirname(__file__), "sw.js",
                               mimetype="application/javascript")
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


# Хук на входящие сообщения: рассылает push при получении пуша с opcode 128
# (notifMessage). Вызывается из recv_loop через threading, поэтому thread-safe.
def maybe_push_notify(packet):
    """Вызвать при получении пакета от сервера MAX."""
    if not _push_subscriptions:
        return
    try:
        opcode = packet.get("opcode") if isinstance(packet, dict) else None
        # opcode 128 = notifMessage (входящее сообщение, см. opcode_map.dart)
        if opcode != 128:
            return
        payload = packet.get("payload") or {}
        msg = payload.get("message") or {}
        sender = payload.get("contact") or {}
        chat = payload.get("chat") or {}
        sender_name = (sender.get("names") or [{}])[0].get("firstName") \
            or sender.get("name") \
            or f"ID {sender.get('id', '?')}"
        text = msg.get("text") or ""
        attaches = msg.get("attaches") or []
        if not text and attaches:
            t = attaches[0].get("_type", "")
            text = {"PHOTO": "📷 Фото", "VIDEO": "🎥 Видео", "STICKER": "😀 Стикер",
                    "AUDIO": "🎵 Аудио", "FILE": "📎 Файл", "GIF": "🎞 GIF"}.get(t, "Вложение")
        if not text:
            return
        chat_title = chat.get("theme") or chat.get("title") or sender_name
        chat_id = payload.get("chatId") or chat.get("id")
        import threading
        threading.Thread(target=_broadcast_push, args=({
            "title": chat_title,
            "body": f"{sender_name}: {text[:120]}" if chat.get("type") == "CHAT" else text[:140],
            "tag": f"chat-{chat_id}",
            "chatId": chat_id,
            "renotify": True,
        },), daemon=True).start()
    except Exception as e:
        logger.warning(f"[push] maybe_push_notify error: {e}")


if __name__ == "__main__":
    debug_mode = os.getenv("FLASK_DEBUG", "False").lower() == "true"
    port = int(os.getenv("PORT", "8080"))
    host = os.getenv("HOST", "0.0.0.0")
    logger.info(f"Starting server on {host}:{port}, debug={debug_mode}")
    try:
        app.run(host=host, port=port, debug=debug_mode)
    except Exception as e:
        # Последний рубеж: если Flask/сервер не смог стартовать (занят порт,
        # ошибка биндинга и т.п.) — печатаем причину в консоль вместо того,
        # чтобы уронить процесс необработанным исключением.
        logger.error(f"[fatal] Не удалось запустить сервер: {e}\n"
                     f"{traceback.format_exc()}")
        print(f"[fatal] Не удалось запустить сервер: {e}", file=sys.stderr)
