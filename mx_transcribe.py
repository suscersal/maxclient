import concurrent.futures
import json
import logging
import os
import shutil
import socket
import threading
import time
import traceback
import urllib.request
import uuid
import zipfile

from flask import jsonify, request, send_from_directory

from mx_storage import SESSION_FILE, load_session, save_session

logger = logging.getLogger(__name__)


ASR_MODEL_CACHE_FILE = os.path.join(os.path.dirname(SESSION_FILE), "vosk-model-ru-small.zip")  # или .zip
ASR_MODEL_EXTRACTED_DIR = os.path.join(os.path.dirname(SESSION_FILE), "vosk-model-ru-small")
ASR_DOWNLOAD_URL = "https://alphacephei.com/vosk/models/vosk-model-small-ru-0.22.zip"  # ~40 МБ

# --- Whisper (whisper.cpp, собственная JNI-сборка — см.
# android/app/src/main/cpp) — альтернатива Vosk, точнее, но тяжелее.
# Дефолт — квантованная small-q5_1 (190 МБ): в отличие от прежней
# gated-AAR (dev.ffmpegkit-maintained), собственная сборка не имеет
# ограничений на квантование, так что нет смысла тянуть полные 466 МБ
# ggml-small.bin ради того же результата. Как и раньше, файл просто .bin —
# распаковывать не нужно. Кто хочет точность повыше — импортирует свою
# модель (см. /api/transcribe/model/import), вплоть до large-v3-turbo.
WHISPER_MODEL_FILE = os.path.join(os.path.dirname(SESSION_FILE), "ggml-small-q5_1.bin")
WHISPER_DOWNLOAD_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin"

_whisper_model_state = {
    "downloading": False,
    "ready": False,
    "error": None,
    "downloadedBytes": 0,
    "totalBytes": 0,
    "debugHeaderHex": None,  # hex первых байт скачанного файла — для диагностики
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
    "stage": None,  # "download" | "decode" | "model_load" | "inference" | "done" | "error"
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
TRANSCRIBE_DEFAULT_URL = os.getenv("TRANSCRIBE_DEFAULT_URL", "http://localhost:8090/v1/audio/transcriptions")
TRANSCRIBE_DEFAULT_MODEL = os.getenv("TRANSCRIBE_DEFAULT_MODEL", "whisper-tiny")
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
TRANSCRIBE_DEFAULT_PROVIDER = os.getenv("TRANSCRIBE_DEFAULT_PROVIDER", "custom")
TRANSCRIBE_YANDEX_API_KEY = os.getenv("TRANSCRIBE_YANDEX_API_KEY", "")
TRANSCRIBE_YANDEX_FOLDER_ID = os.getenv("TRANSCRIBE_YANDEX_FOLDER_ID", "")
TRANSCRIBE_YANDEX_URL = os.getenv(
    "TRANSCRIBE_YANDEX_URL", "https://stt.api.cloud.yandex.net/speech/v1/stt:recognize"
)
# Yandex SpeechKit хочет lang в виде "ru-RU", а не просто "ru" — маппинг для
# самых частых случаев, остальное прокидываем как есть.
TRANSCRIBE_YANDEX_LANG_MAP = {"ru": "ru-RU", "en": "en-US"}

TRANSCRIBE_GROQ_API_KEY = os.getenv("TRANSCRIBE_GROQ_API_KEY", "")
TRANSCRIBE_GROQ_URL = os.getenv("TRANSCRIBE_GROQ_URL", "https://api.groq.com/openai/v1/audio/transcriptions")
TRANSCRIBE_GROQ_MODEL = os.getenv("TRANSCRIBE_GROQ_MODEL", "whisper-large-v3-turbo")
# Таймаут для on-device распознавания (Vosk/Whisper через JNI) — отдельный
# от TRANSCRIBE_TIMEOUT выше (тот — для внешнего сервера по сети). На
# слабых устройствах Whisper-инференс может идти долго даже в норме,
# поэтому лимит заметно больше, но конечен — чтобы запрос не висел вечно.
TRANSCRIBE_ONDEVICE_TIMEOUT = int(os.getenv("TRANSCRIBE_ONDEVICE_TIMEOUT", "100"))
TRANSCRIBE_CACHE_FILE = os.getenv(
    "TRANSCRIBE_CACHE_FILE", os.path.join(os.path.dirname(SESSION_FILE), "transcribe_cache.json")
)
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
    actual_dir = (
        os.path.join(os.path.dirname(ASR_MODEL_EXTRACTED_DIR), extracted_name) if extracted_name else None
    )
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
        _asr_model_state.update({"downloading": True, "error": None, "downloadedBytes": 0, "totalBytes": 0})

    tmp_path = ASR_MODEL_CACHE_FILE + ".part"
    timeout = int(os.getenv("ASR_MODEL_DOWNLOAD_TIMEOUT", "60"))
    max_retries = int(os.getenv("ASR_MODEL_DOWNLOAD_RETRIES", "5"))
    try:
        logger.info(f"[transcribe] downloading Vosk model from {ASR_DOWNLOAD_URL} (~40MB, one-time)…")
        total = 0
        attempt = 0
        while True:
            downloaded_so_far = os.path.getsize(tmp_path) if os.path.exists(tmp_path) else 0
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
                        total = (
                            downloaded_so_far + int(content_length)
                            if (resume and resp.status == 206)
                            else int(content_length)
                        )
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
                logger.warning(f"[transcribe] transient network error ({e}), retry {attempt}/{max_retries}…")
                time.sleep(min(2**attempt, 30))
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
        _asr_model_state.update({"ready": False, "error": None, "downloadedBytes": 0, "totalBytes": 0})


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
    from android.media import MediaExtractor, MediaCodec, MediaFormat, MediaCodecList, MediaCodecInfo

    tmp_in = os.path.join(os.path.dirname(SESSION_FILE), f"_asr_in_{uuid.uuid4().hex}.ogg")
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
                        codec.queueInputBuffer(in_idx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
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
    logger.debug(f"[transcribe][debug] _install_whisper_model_from_file: src={src_path} size={_size} bytes")
    if not os.path.isfile(src_path) or _size < 1024 * 1024:
        msg = "файл слишком маленький — это точно ggml-модель Whisper?"
        logger.warning(f"[transcribe] {msg}")
        _whisper_model_state["error"] = msg
        return False
    with open(src_path, "rb") as f:
        head = f.read(64)
    magic = head[:4]
    logger.debug(f"[transcribe][debug] first 64 bytes (repr): {head!r}")
    # ВАЖНО: магическое число GGML — это uint32 0x67676d6c, записанный в
    # файл little-endian. На диске это даёт байты 6c 6d 67 67, т.е. текст
    # "lmgg", а НЕ буквальное "ggml" — раньше здесь было неверное сравнение
    # (сравнивали с "ggml" напрямую), из-за чего валидные GGML-модели
    # ошибочно отбраковывались. Проверяем оба варианта на случай, если
    # где-то встретится файл, где магия записана как обычная ASCII-строка.
    if magic not in (b"lmgg", b"ggml"):
        msg = "файл не похож на GGML-модель whisper.cpp (нет сигнатуры 'ggml'/'lmgg' в начале)"
        logger.warning(f"[transcribe] {msg} | magic_got={magic!r} magic_expected=b'lmgg' or b'ggml'")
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
            logger.debug(f"[transcribe][debug] found existing .part: size={_part_size} magic={_head!r}")
            if _head not in (b"lmgg", b"ggml"):
                logger.warning(
                    "[transcribe] stale/corrupt .part file found (not GGML), removing before retry"
                )
                try:
                    os.remove(_tmp_check)
                except Exception:
                    pass
        _whisper_model_state.update(
            {"downloading": True, "error": None, "downloadedBytes": 0, "totalBytes": 0}
        )

    tmp_path = WHISPER_MODEL_FILE + ".part"
    timeout = int(os.getenv("ASR_MODEL_DOWNLOAD_TIMEOUT", "60"))
    max_retries = int(os.getenv("ASR_MODEL_DOWNLOAD_RETRIES", "5"))
    try:
        logger.info(f"[transcribe] downloading Whisper model from {WHISPER_DOWNLOAD_URL} (~466MB, one-time)…")
        total = 0
        attempt = 0
        while True:
            downloaded_so_far = os.path.getsize(tmp_path) if os.path.exists(tmp_path) else 0
            headers = {"User-Agent": "Mozilla/5.0"}
            resume = downloaded_so_far > 0
            if resume:
                headers["Range"] = f"bytes={downloaded_so_far}-"
            req = urllib.request.Request(WHISPER_DOWNLOAD_URL, headers=headers)
            logger.debug(
                f"[transcribe][debug] request attempt={attempt} resume={resume} "
                f"downloaded_so_far={downloaded_so_far} headers={headers}"
            )
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    logger.debug(
                        f"[transcribe][debug] response status={resp.status} "
                        f"content-type={resp.getheader('Content-Type')!r} "
                        f"content-length={resp.getheader('Content-Length')!r} "
                        f"final_url={resp.geturl()!r}"
                    )
                    if resume and resp.status != 206:
                        downloaded_so_far = 0
                        mode = "wb"
                    else:
                        mode = "ab" if resume else "wb"
                    content_length = resp.getheader("Content-Length")
                    if content_length:
                        total = (
                            downloaded_so_far + int(content_length)
                            if (resume and resp.status == 206)
                            else int(content_length)
                        )
                    _content_type = resp.getheader("Content-Type") or ""
                    if "html" in _content_type.lower() or "text" in _content_type.lower():
                        logger.warning(
                            f"[transcribe][debug] SUSPICIOUS content-type "
                            f"({_content_type!r}) — сервер, вероятно, вернул "
                            f"HTML-страницу (блокировка/редирект/логин) вместо .bin"
                        )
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
                logger.warning(f"[transcribe] transient network error ({e}), retry {attempt}/{max_retries}…")
                time.sleep(min(2**attempt, 30))
                continue

        # Простая проверка целостности — ggml-файлы весят сотни МБ, битый/
        # оборванный докачанный файл почти наверняка меньше ожидаемого total.
        logger.debug(
            f"[transcribe][debug] download loop finished: "
            f"final_size={os.path.getsize(tmp_path) if os.path.exists(tmp_path) else -1} "
            f"expected_total={total}"
        )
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
        _whisper_model_state.update({"ready": False, "error": None, "downloadedBytes": 0, "totalBytes": 0})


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
        f"model_exists={os.path.exists(WHISPER_MODEL_FILE)}"
    )
    if not _whisper_model_state.get("ready"):
        raise RuntimeError("модель ещё не скачана")
    from com.suscersal.maxclient import WhisperBridge
    from java import jarray, jbyte

    _set_transcribe_progress("decode", f"декодируем {len(audio_bytes)} байт аудио (MediaCodec)…")
    pcm = _decode_audio_to_pcm16(audio_bytes)
    logger.debug(
        f"[transcribe][debug] decoded PCM16: {len(pcm) if pcm else 0} bytes "
        f"(~{(len(pcm) / 2 / 16000):.1f}s at 16kHz mono, if that's the decoder's output rate)"
    )
    if not pcm:
        _set_transcribe_progress("error", "декодирование не дало данных (пустой PCM)")
        raise RuntimeError("не удалось декодировать аудио")
    _set_transcribe_progress("decode", f"декодировано {len(pcm)} байт PCM (~{len(pcm) / 2 / 16000:.1f}с)")

    _set_transcribe_progress(
        "model_load",
        "загружаем/переиспользуем контекст модели в JNI "
        "(первый вызов может быть медленным — чтение ~190МБ с диска)…",
    )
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
        f"(already_loaded_before={already_loaded}, ok={loaded_ok})",
    )
    if not loaded_ok:
        raise RuntimeError(
            f"WhisperBridge.loadModel вернул false после {_model_load_sec}с — "
            f"nativeInitContext не смог загрузить модель"
        )

    # Оставляем небольшой запас (2с) до TRANSCRIBE_ONDEVICE_TIMEOUT, чтобы
    # native abort_callback успел сработать и вернуть исключение раньше,
    # чем внешний Python-таймаут (тот теперь просто подстраховка на случай
    # старой/непересобранной .so без abort_callback).
    _timeout_ms = max(1000, (TRANSCRIBE_ONDEVICE_TIMEOUT - 2) * 1000)
    _set_transcribe_progress(
        "inference",
        f"whisper_full() запущен, лимит {_timeout_ms}мс "
        "(модель уже загружена — сюда попадает только сам инференс)",
    )
    text = WhisperBridge.transcribe(WHISPER_MODEL_FILE, jarray(jbyte)(pcm), language, _timeout_ms)
    logger.debug(f"[transcribe][debug] WhisperBridge.transcribe raw result: {text!r}")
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
            "Не задан TRANSCRIBE_YANDEX_API_KEY / yandexApiKey — нужен API-ключ Yandex Cloud (Api-Key)"
        )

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
        "(сторонний сервис — не локальный/пользовательский сервер)"
    )
    with urllib.request.urlopen(req, timeout=TRANSCRIBE_TIMEOUT) as resp:
        raw = resp.read().decode("utf-8")
    parsed = json.loads(raw)
    if parsed.get("error_code"):
        raise RuntimeError(f"Yandex SpeechKit: {parsed.get('error_code')} — {parsed.get('error_message')}")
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
            "Не задан TRANSCRIBE_GROQ_API_KEY / groqApiKey — нужен бесплатный API-ключ с console.groq.com"
        )

    boundary = uuid.uuid4().hex
    ext = (
        "ogg"
        if "ogg" in (content_type or "")
        else "webm"
        if "webm" in (content_type or "")
        else "wav"
        if "wav" in (content_type or "")
        else "bin"
    )

    def _field(name, value):
        return (f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n').encode(
            "utf-8"
        )

    body = b""
    body += _field("model", TRANSCRIBE_GROQ_MODEL)
    if cfg.get("language"):
        body += _field("language", cfg["language"])
    body += (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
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
        "(сторонний сервис — не локальный/пользовательский сервер)"
    )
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
    ext = (
        "ogg"
        if "ogg" in (content_type or "")
        else "webm"
        if "webm" in (content_type or "")
        else "wav"
        if "wav" in (content_type or "")
        else "bin"
    )

    def _field(name, value):
        return (f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n').encode(
            "utf-8"
        )

    body = b""
    body += _field("model", cfg["model"])
    if cfg.get("language"):
        body += _field("language", cfg["language"])
    body += (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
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


# --- TinyASR (распознавание на устройстве, WASM в браузере) -------------------
# Бридж только раздаёт файлы: при первом запросе качает их с GitHub (фиксированный
# коммит, проверка sha256) и кладёт рядом с сессией. tinyasr и модели — GPL-3.0.
_TINYASR_BASE = "https://raw.githubusercontent.com/dkaraush/tinyasr/39021c5372df3d311c9968583c60331e03ab097b/"
_TINYASR_FILES = {
    "tinyasr.wasm": ("web/tinyasr.wasm", "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7"),
    "tinyasr-relaxed.wasm": (
        "web/tinyasr-relaxed.wasm",
        "02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d",
    ),
    "en-ru-uk.tzf.gz": (
        "models/en-ru-uk.tzf.gz",
        "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
    ),
    "silero_vad.onnx.gz": (
        "models/silero_vad.onnx.gz",
        "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
    ),
}
_tinyasr_lock = threading.Lock()


def register_transcription(app, fetch_once, android_available, java_diagnostics):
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
            logger.warning(f"[transcribe][max-native] сервер вернул ошибку (cmd=768): {err_payload!r}")
            msg = (
                err_payload.get("localizedMessage")
                or err_payload.get("message")
                or str(err_payload)
                or "неизвестная ошибка сервера"
            )
            return jsonify({"error": f"MAX API error: {msg}", "raw": err_payload}), 502

        resp_payload = packet.get("payload") or {}
        if not isinstance(resp_payload, dict):
            return jsonify({"error": "Некорректный ответ сервера"}), 502

        status = resp_payload.get("transcriptionStatus", -1)
        if status != 1:
            logger.warning(
                f"[transcribe][max-native] неожиданный payload (opcode={packet.get('opcode')}, cmd={packet.get('cmd')}): {resp_payload!r}"
            )
            return jsonify(
                {"error": f"Сервер не смог расшифровать (status={status})", "raw": resp_payload}
            ), 502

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
            return jsonify(
                {"error": f"onDeviceEngine должен быть одним из {TRANSCRIBE_ONDEVICE_ENGINES}"}
            ), 400
        requested_provider = (data.get("provider") or "").strip() or None
        if requested_provider and requested_provider not in TRANSCRIBE_PROVIDERS:
            return jsonify({"error": f"provider должен быть одним из {TRANSCRIBE_PROVIDERS}"}), 400
        cfg = _save_transcribe_settings(
            {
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
            }
        )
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
        return jsonify(java_diagnostics())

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
        return jsonify(
            {
                **_ondevice_model_state(current_engine),
                "engine": current_engine,
                "onDeviceSupported": android_available(),
                "vosk": _asr_model_state,
                "whisper": _whisper_model_state,
            }
        )

    @app.route("/api/transcribe/model/download", methods=["POST"])
    def transcribe_model_download():
        data = request.get_json(silent=True) or {}
        requested = data.get("engine") or request.args.get("engine")
        if requested and requested not in TRANSCRIBE_ONDEVICE_ENGINES:
            return jsonify({"error": f"engine должен быть одним из {TRANSCRIBE_ONDEVICE_ENGINES}"}), 400
        engine = requested or _get_transcribe_settings()["onDeviceEngine"]
        threading.Thread(target=_ensure_ondevice_model_cached, args=(engine,), daemon=True).start()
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
        with _asr_model_lock if engine == "vosk" else _whisper_model_lock:
            if state["downloading"]:
                return jsonify(
                    {"error": "Уже идёт скачивание модели — дождитесь окончания или перезапустите приложение"}
                ), 409
            state.update({"downloading": True, "error": None, "downloadedBytes": 0, "totalBytes": 0})

        _ensure_asr_download_dir()  # общая для обоих движков директория кеша
        suffix = ".zip" if engine == "vosk" else ".bin"
        tmp_path = os.path.join(os.path.dirname(SESSION_FILE), f"_import_{engine}_{uuid.uuid4().hex}{suffix}")
        try:
            f.save(tmp_path)
            if os.path.getsize(tmp_path) == 0:
                state["error"] = "Пустой файл"
                return jsonify({"error": "Пустой файл"}), 400

            ok = (
                _install_vosk_model_from_zip(tmp_path)
                if engine == "vosk"
                else _install_whisper_model_from_file(tmp_path)
            )
            if not ok:
                return jsonify(
                    {"error": state.get("error") or "Не удалось установить модель", "engine": engine}
                ), 400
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
                "download", f"скачано {len(audio_bytes)} байт, content-type={content_type}"
            )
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
                        _run_transcribe_ondevice_dispatch, audio_bytes, engine, cfg["language"]
                    )
                    try:
                        text = _future.result(timeout=TRANSCRIBE_ONDEVICE_TIMEOUT)
                    except concurrent.futures.TimeoutError:
                        raise TimeoutError(
                            f"распознавание не уложилось в {TRANSCRIBE_ONDEVICE_TIMEOUT}с "
                            f"(движок: {engine}) — вероятно, слишком длинное сообщение "
                            f"или устройство не тянет модель"
                        )
                _base_diag["ondeviceResultLen"] = len(text or "")
                _base_diag["ondeviceElapsedSec"] = round(time.time() - _t0, 1)
            except Exception as e:
                ondevice_error = e
                _set_transcribe_progress("error", f"{e}")
                logger.warning(
                    f"[transcribe] on-device ({engine}) failed after "
                    f"{time.time() - _t0:.1f}s: {e}\n{traceback.format_exc()}"
                )
                ondevice_diag = java_diagnostics()
                ondevice_diag.update(_base_diag)
                ondevice_diag["ondeviceElapsedSec"] = round(time.time() - _t0, 1)
                ondevice_diag["exception"] = str(e)
                ondevice_diag["traceback"] = traceback.format_exc()

        _has_external = bool(cfg.get("url")) or cfg.get("provider") in ("yandex", "groq")
        if not text and _has_external:
            try:
                text = _run_transcribe(audio_bytes, content_type)
            except Exception as e:
                logger.warning(f"[transcribe] fallback server failed: {e}")
                if ondevice_error is not None:
                    return jsonify(
                        {
                            "error": f"Локально: {ondevice_error}; сервер: {e}",
                            "diag": ondevice_diag or _base_diag,
                        }
                    ), 502
                return jsonify(
                    {
                        "error": "Внешний сервис распознавания недоступен. "
                        "Проверьте адрес/ключ провайдера в настройках.",
                        "diag": _base_diag,
                    }
                ), 502

        if not text:
            if not ondevice_state.get("ready") and not _has_external:
                return jsonify(
                    {
                        "error": "Внешний провайдер расшифровки не настроен — "
                        "укажите url (custom) или ключ (yandex/groq) в настройках"
                    }
                ), 400
            return jsonify(
                {
                    "error": f"Не удалось распознать речь: {ondevice_error or 'пустой результат'}",
                    "diag": ondevice_diag or _base_diag,
                }
            ), 502

        return jsonify({"text": text, "cached": False})
