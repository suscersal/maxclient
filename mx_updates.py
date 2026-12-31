import json
import logging
import re
import time
import urllib.request

logger = logging.getLogger(__name__)


# --- Уведомление о новой версии APK (как showUpdatePrompt в roblox-studio-web, но проверка на стороне сервера).
# Берём только stable-релизы (не draft/prerelease): hot-update релизы помечены prerelease и ставятся сами (OtaUpdater).
# versionCode APK = номер запуска CI; в названии релиза он есть как «MAX Client <tag> (v1.N)», иначе — в теге build-N. ---

_UPDATE_RELEASES_URL = "https://api.github.com/repos/suscersal/maxclient/releases?per_page=30"
_update_cache = {"latest": None, "checkedAt": 0.0}
_UPDATE_CACHE_TTL = 600  # у GitHub API жёсткий лимит для анонимных запросов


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
    assets = [
        a
        for a in (rel.get("assets") or [])
        if isinstance(a, dict)
        and str(a.get("name", "")).lower().endswith(".apk")
        and a.get("browser_download_url")
    ]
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
            best = {
                "tag": rel.get("tag_name"),
                "versionCode": ver[0],
                "versionName": ver[1],
                "url": rel.get("html_url") or "https://github.com/suscersal/maxclient/releases/latest",
                "apkUrl": apk.get("browser_download_url"),
                "apkName": apk.get("name"),
                "apkSize": apk.get("size"),
            }
    return best


def get_latest_stable_release():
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
        _update_cache["checkedAt"] = now - _UPDATE_CACHE_TTL + 60  # повторим через минуту
    return _update_cache["latest"]
