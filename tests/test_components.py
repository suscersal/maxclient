"""Offline checks. Run with python3 -m unittest discover -s tests."""

import io
import tempfile
import threading
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch
from uuid import uuid4

import mx_storage
import mx_transcribe
from mx_protocol import MaxClient

with patch("threading.Thread.start"):
    import bridge


class ComponentsTest(unittest.TestCase):
    @patch("urllib.request.urlopen")
    def test_transcription_keeps_groq_credentials_out_of_custom_requests(self, post):
        cfg = {"url": "https://example.invalid/asr", "model": "local", "groqApiKey": "test-key"}
        response = post.return_value.__enter__.return_value
        response.read.return_value = b'{"text":"cloud"}'
        self.assertEqual(
            mx_transcribe._run_transcribe(b"voice", "audio/ogg", {**cfg, "provider": "groq"}), "cloud"
        )
        request = post.call_args.args[0]
        self.assertEqual(request.full_url, mx_transcribe.TRANSCRIBE_GROQ_URL)
        self.assertEqual(request.get_header("Authorization"), "Bearer test-key")

        response.read.return_value = b"plain text"
        self.assertEqual(mx_transcribe._run_transcribe(b"voice", "audio/ogg", cfg), "plain text")
        request = post.call_args.args[0]
        self.assertEqual(request.full_url, cfg["url"])
        self.assertIsNone(request.get_header("Authorization"))
        self.assertIn(b'filename="voice.ogg"\r\nContent-Type: audio/ogg\r\n\r\nvoice\r\n', request.data)

    def test_export_is_account_scoped_and_has_local_media(self):
        messages = [{"id": n, "time": n * 1000, "sender": 42, "text": "<script>"} for n in range(1, 53)]
        messages[0]["attaches"] = [
            {"_type": "PHOTO", "url": "https://st.max.ru/test"},
            {"_type": "VIDEO", "token": "private-token", "videoId": 99},
            {"_type": "PHOTO", "url": "https://example.invalid/test"},
        ]

        def answer(op, params, timeout):
            if op == 49:
                data = {"messages": [m for m in messages if m["time"] < params["from"]][-50:]}
            else:
                self.assertEqual(op, 83)
                data = {"MP4_720": "https://test.okcdn.ru/video"}
            return {"cmd": 256, "payload": data}

        class Media(io.BytesIO):
            status = 200

        relay = Mock(_acct=1, _connected=True, send_wait=answer)
        api = bridge.app.test_client()
        with (
            patch.dict(bridge._active_client_for_push, client=relay),
            patch("urllib.request.build_opener") as opener,
        ):
            opener.return_value.open.side_effect = [Media(b"photo"), Media(b"video")]
            self.assertEqual(api.post("/api/export-chat?acc=2", json={"chatId": 1}).status_code, 409)
            response = api.post("/api/export-chat", json={"chatId": 1})
        with response, zipfile.ZipFile(io.BytesIO(response.data)) as archive:
            self.assertEqual(response.headers["X-Missing-Attachments"], "1")
            self.assertEqual(archive.read("media/0-0.jpg"), b"photo")
            self.assertEqual(archive.read("media/0-1.mp4"), b"video")
            page = archive.read("index.html")
            self.assertEqual(page.count(b"<article>"), len(messages))
            self.assertNotIn(b"<script>", page)
            self.assertNotIn(b"private-token", page)

    def test_upload_progress_and_cancellation(self):
        client = bridge.app.test_client()
        api = bridge.app.test_client()
        upload_id = str(uuid4())
        status = "/api/uploads/" + upload_id
        data = b"x" * 600000
        relay = Mock(_acct=2, _connected=True)
        relay.send_wait.return_value = {
            "cmd": 256,
            "payload": {"info": [{"url": "https://example.invalid/upload", "fileId": 123, "token": "test"}]},
        }

        def receive(request, timeout):
            chunks = iter(request.data)
            chunk = next(chunks)
            second = next(chunks)
            self.assertEqual(bytes(chunk) + bytes(second), data[: len(chunk) + len(second)])
            self.assertFalse(api.delete(status).json["active"])
            progress = api.get(status + "?acc=2").json
            self.assertEqual(progress, {"active": True, "sent": len(chunk), "total": len(data)})
            self.assertTrue(api.delete(status + "?acc=2").json["active"])
            with self.assertRaises(InterruptedError):
                next(chunks)
            raise InterruptedError("Загрузка отменена")

        with (
            patch.dict(bridge._active_client_for_push, client=relay),
            patch("urllib.request.urlopen", side_effect=receive),
            patch.object(bridge, "fetch_once") as fallback,
        ):
            response = client.post(
                "/api/upload-file?acc=2",
                headers={"X-Upload-ID": upload_id},
                data={"file": (io.BytesIO(data), "test.bin")},
            )
        relay.send_wait.assert_called_once_with(87, {"count": 1}, timeout=20)
        fallback.assert_not_called()
        self.assertEqual(response.json["error"], "Загрузка отменена")
        self.assertFalse(api.get(status + "?acc=2").json["active"])

    def test_photo_upload_preserves_multipart(self):
        response = MagicMock(status=200)
        response.read.return_value = b'{"photoToken":"photo"}'
        packet = {"cmd": 256, "payload": {"url": "https://example.invalid/photo"}}
        with (
            patch.object(bridge, "_op_via_session", return_value=packet),
            patch("urllib.request.urlopen") as post,
        ):
            post.return_value.__enter__.return_value = response
            result = bridge.app.test_client().post(
                "/api/upload-photo",
                headers={"X-Upload-ID": str(uuid4())},
                data={"file": (io.BytesIO(b"sample"), "test.jpg")},
            )
        self.assertEqual(result.json["photoToken"], "photo")
        request = post.call_args.args[0]
        body = b"".join(request.data)
        self.assertEqual(int(request.get_header("Content-length")), len(body))
        self.assertIn(b"Content-Type: image/jpeg\r\n\r\nsample\r\n", body)

    def test_api_and_assets(self):
        client = bridge.app.test_client()
        for url in ("/?ui=classic", "/tg/", "/api/transcribe/settings", "/api/account/status"):
            with self.subTest(url=url), client.get(url) as response:
                self.assertEqual(response.status_code, 200)
        for name in ("mx-ui.js", "mx-ui.css", "mx-ui-navigation.js"):
            self.assertIn(name, bridge._tg_boot_info()["files"])
            with client.get("/tg/" + name) as response:
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.cache_control.no_cache)

    def test_cache_is_per_account(self):
        client = bridge.app.test_client()
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.multiple(
                mx_storage,
                SESSION_KEY_FILE=str(Path(tmp, "session.key")),
                MESSAGES_CACHE_FILE=str(Path(tmp, "messages.json")),
                _messages_mem={},
            ),
        ):
            url = "/api/messages-cache"
            data = {"chatId": "1", "messages": [{"time": 42, "text": "test"}]}
            self.assertTrue(client.post(url + "?acc=2", json=data).json["success"])
            mx_storage._messages_mem.clear()
            self.assertFalse(client.get(url + "?chatId=1").json["success"])
            self.assertEqual(client.get(url + "?chatId=1&acc=2").json["data"]["messages"], data["messages"])

    def test_relay_does_not_reuse_pending_sequence(self):
        client = MaxClient()
        client.sock = Mock()
        sent = threading.Event()
        client.sock.sendall.side_effect = lambda _: sent.set()
        with ThreadPoolExecutor(1) as pool:
            result = pool.submit(client.send_wait, 88, {}, 3)
            self.assertTrue(sent.wait(2))
            client.seq = 0
            self.assertEqual(client.send(19, {}), 2)
            self.assertFalse(client.deliver_reply({"seq": 1, "opcode": 19}))
            reply = {"seq": 1, "opcode": 88}
            self.assertTrue(client.deliver_reply(reply))
            self.assertEqual(result.result(), reply)
            self.assertFalse(client.deliver_reply(reply))

    def test_failed_send_releases_sequence(self):
        client = MaxClient()
        client.sock = Mock()
        client.sock.sendall.side_effect = OSError("offline")
        with self.assertRaises(OSError):
            client.send_wait(88, {})
        self.assertFalse(client.deliver_reply({"seq": 1, "opcode": 88}))
