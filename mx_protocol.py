import logging
import os
import random
import re
import socket
import ssl
import struct
import threading
import uuid

import lz4.block
import msgpack

from mx_devices import get_active_profile, get_or_create_device_id

logger = logging.getLogger(__name__)


HOST = os.getenv("MAX_HOST", "api.oneme.ru")
PORT = int(os.getenv("MAX_PORT", "443"))
TIMEOUT = int(os.getenv("SOCKET_TIMEOUT", "15"))
# Сколько ждём подключения к серверу MAX, прежде чем считать, что интернета
# нет, и сообщить об этом клиенту, а не зависать навсегда (см. connect() и
# relay() ниже — раньше socket.create_connection() не имел таймаута вовсе).
CONNECT_TIMEOUT = int(os.getenv("CONNECT_TIMEOUT", "7"))
# Версия связана с buildNumber и _compute_auth_mode в bridge.py.
FALLBACK_APP_VERSION = "26.23.2"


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


_JS_SAFE_INT = 2**53 - 1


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
            waiter = (ev, box, opcode)
            self._waiters[seq] = waiter
            try:
                self.sock.sendall(pkt)
            except Exception:
                del self._waiters[seq]
                raise
        if not ev.wait(timeout):
            with self._lock:
                if self._waiters.get(seq) is waiter:
                    del self._waiters[seq]
            return None
        return box.get("p")

    def deliver_reply(self, packet):
        with self._lock:
            seq = packet.get("seq")
            waiter = self._waiters.get(seq)
            if not waiter or waiter[2] != packet.get("opcode"):
                return False
            del self._waiters[seq]
            event, box, _ = waiter
            box["p"] = packet
            event.set()
            return True

    def pack(self, opcode: int, payload: dict) -> bytes:
        # Ответы на запросы bridge не должны попасть в relay при обороте счётчика.
        for _ in range(256):
            self.seq = (self.seq + 1) % 256
            if self.seq not in self._waiters:
                break
        else:
            raise RuntimeError("Все номера запросов заняты")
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

        ver, cmd, seq, opcode, packed_len = struct.unpack(">BHBHI", self.buf[:10])
        comp_flag = packed_len >> 24
        payload_len = packed_len & 0x00FFFFFF

        while len(self.buf) < 10 + payload_len:
            self._recv_exact_more()

        payload_bytes = self.buf[10 : 10 + payload_len]
        self.buf = self.buf[10 + payload_len :]

        payload = None
        if payload_bytes:
            try:
                data_to_parse = payload_bytes
                if comp_flag:
                    data_to_parse = _lz4_decompress_block(payload_bytes)
                parsed = msgpack.unpackb(data_to_parse, raw=True, strict_map_key=False)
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
                "appVersion": FALLBACK_APP_VERSION,
                "screen": profile["screen"],
                "timezone": "Europe/Moscow",
                "pushDeviceType": "GCM",
                "arch": profile["arch"],
                "buildNumber": profile["buildNumber"],
            },
        }
        if existing_token:
            payload["token"] = existing_token
            logger.info("[handshake] Using saved session")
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
