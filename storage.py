"""Validated shared site state with SQLite or PostgreSQL persistence.

This module does not read environment variables or start a server. The caller
supplies configuration and calls ``initialize`` before accepting requests.
"""

from __future__ import annotations

import base64
import binascii
import copy
import http.client
import importlib
import json
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit


DEFAULT_TITLE = "Velvet"
MAX_BOOKMARKS = 200
MAX_IMAGE_DATA_CHARS = 650 * 1024
MAX_ICON_BYTES = 450 * 1024
MAX_SNAPSHOT_BYTES = 7 * 1024 * 1024
MAX_RENDER_ENV_SNAPSHOT_BYTES = 64 * 1024
RENDER_ENV_VAR_NAME = "SITE_DATA_JSON"
SAFE_RATIOS = {"4/3", "1/1", "16/9", "3/4"}
ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,100}\Z")
IMAGE_PATTERN = re.compile(
    r"data:image/(png|jpeg|webp|x-icon|vnd\.microsoft\.icon);base64,"
    r"([A-Za-z0-9+/]+={0,2})\Z"
)


class StorageError(Exception):
    """Storage cannot currently return or persist the shared state."""


class ValidationError(StorageError):
    """The supplied site state is malformed or exceeds the supported limits."""


class ConflictError(StorageError):
    """Another editor saved a newer revision before this update."""


def _text(value: object, label: str, limit: int) -> str:
    if not isinstance(value, str) or len(value) > limit:
        raise ValidationError(f"{label} must be text of at most {limit} characters.")
    if any(ord(char) < 32 or ord(char) == 127 or 0xD800 <= ord(char) <= 0xDFFF for char in value):
        raise ValidationError(f"{label} contains unsupported characters.")
    return value


def _url(value: object) -> tuple[str, tuple]:
    value = _text(value, "Website URL", 2048)
    if not value or "\\" in value or any(char.isspace() for char in value):
        raise ValidationError("Website URLs must be complete http or https addresses.")
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        raise ValidationError("Website URLs must be complete http or https addresses.") from None
    if parsed.scheme not in {"http", "https"} or not hostname:
        raise ValidationError("Website URLs must be complete http or https addresses.")
    # Match the browser's common canonical forms for duplicate detection, while
    # preserving the supplied path, credentials, query, and fragment exactly.
    effective_port = port if port is not None else (443 if parsed.scheme == "https" else 80)
    identity = (parsed.scheme, hostname.lower(), effective_port, parsed.username,
                parsed.password, parsed.path or "/", parsed.query, parsed.fragment)
    return value, identity


def _raster_image(value: object, label: str, *, icon: bool = False) -> str:
    if not isinstance(value, str) or len(value) > MAX_IMAGE_DATA_CHARS:
        raise ValidationError(f"{label} is too large or is not a supported image.")
    if not value:
        return ""
    match = IMAGE_PATTERN.fullmatch(value)
    if not match:
        raise ValidationError(f"{label} must be a PNG, JPEG, WEBP, or ICO data image.")
    try:
        raw = base64.b64decode(match.group(2), validate=True)
    except (ValueError, binascii.Error):
        raise ValidationError(f"{label} contains invalid image data.") from None
    if icon and len(raw) > MAX_ICON_BYTES:
        raise ValidationError("Website icon must be no larger than 450 KB.")
    mime = match.group(1)
    valid_signature = {
        "png": raw.startswith(b"\x89PNG\r\n\x1a\n"),
        "jpeg": raw.startswith(b"\xff\xd8\xff"),
        "webp": len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP",
        "x-icon": raw.startswith(b"\x00\x00\x01\x00"),
        "vnd.microsoft.icon": raw.startswith(b"\x00\x00\x01\x00"),
    }[mime]
    if not valid_signature:
        raise ValidationError(f"{label} does not match its declared image type.")
    return value


def validate_payload(payload: object) -> dict:
    """Return a clean independent state dict or raise ``ValidationError``."""
    if not isinstance(payload, dict) or set(payload) != {"bookmarks", "settings", "revision"}:
        raise ValidationError("Provide bookmarks, settings, and the current revision.")
    revision = payload["revision"]
    if type(revision) is not int or not 0 <= revision < 2**63 - 1:
        raise ValidationError("Revision must be a non-negative integer.")
    source = payload["bookmarks"]
    if not isinstance(source, list) or len(source) > MAX_BOOKMARKS:
        raise ValidationError(f"The wall supports at most {MAX_BOOKMARKS} bookmarks.")
    bookmarks = []
    seen_ids: set[str] = set()
    seen_urls: set[tuple] = set()
    required = {"id", "url", "title", "ratio", "advisory"}
    for item in source:
        if not isinstance(item, dict) or not required <= set(item) or set(item) - required - {"image"}:
            raise ValidationError("Each bookmark must include id, URL, title, ratio, and advisory.")
        item_id = item["id"]
        if not isinstance(item_id, str) or not ID_PATTERN.fullmatch(item_id):
            raise ValidationError("Bookmark IDs must use 1–100 letters, digits, underscores, or hyphens.")
        url, url_identity = _url(item["url"])
        if item_id in seen_ids or url_identity in seen_urls:
            raise ValidationError("Bookmark IDs and website URLs must be unique.")
        seen_ids.add(item_id)
        seen_urls.add(url_identity)
        title = _text(item["title"], "Bookmark title", 70).strip()
        ratio = item["ratio"]
        if not isinstance(ratio, str) or ratio not in SAFE_RATIOS:
            raise ValidationError("Choose a supported thumbnail ratio.")
        if type(item["advisory"]) is not bool:
            raise ValidationError("The 18+ advisory must be true or false.")
        bookmarks.append({"id": item_id, "url": url, "title": title, "ratio": ratio,
                          "advisory": item["advisory"],
                          "image": _raster_image(item.get("image", ""), "Thumbnail")})
    settings = payload["settings"]
    if not isinstance(settings, dict) or set(settings) != {"title", "icon"}:
        raise ValidationError("Provide the website title and icon settings.")
    title = _text(settings["title"], "Website title", 42).strip() or DEFAULT_TITLE
    icon = _raster_image(settings["icon"], "Website icon", icon=True)
    state = {"bookmarks": bookmarks, "settings": {"title": title, "icon": icon}, "revision": revision}
    # Leave headroom below the HTTP request limit, including the revision and
    # UTF-8 text, so every accepted snapshot can be sent back for another edit.
    serialized = json.dumps(state, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if len(serialized.encode("utf-8")) > MAX_SNAPSHOT_BYTES:
        raise ValidationError("The total snapshot size is too large (maximum 7 MiB). Reduce custom images before saving.")
    return state


class SiteStore:
    """A single shared site state with an optimistic revision guard."""

    def __init__(self, database_url: str = "", sqlite_path: Path | str = Path("data/velvet.sqlite3")):
        if not isinstance(database_url, str):
            raise ValidationError("DATABASE_URL must be a PostgreSQL connection URL.")
        self.database_url = database_url.strip()
        try:
            scheme = urlsplit(self.database_url).scheme if self.database_url else ""
        except ValueError:
            raise ValidationError("DATABASE_URL must be a PostgreSQL connection URL.") from None
        if self.database_url and scheme not in {"postgres", "postgresql"}:
            raise ValidationError("DATABASE_URL must use postgres:// or postgresql://.")
        self.sqlite_path = Path(sqlite_path)
        self._postgres = bool(self.database_url)

    def _connect(self):
        try:
            if self._postgres:
                try:
                    psycopg = importlib.import_module("psycopg")
                except ImportError:
                    raise StorageError("PostgreSQL support requires psycopg. Install requirements.txt.") from None
                return psycopg.connect(self.database_url, connect_timeout=10)
            return sqlite3.connect(str(self.sqlite_path), timeout=10)
        except StorageError:
            raise
        except Exception:
            raise StorageError("Shared storage is unavailable. Check the server storage configuration.") from None

    def initialize(self) -> None:
        connection = None
        try:
            if not self._postgres:
                self.sqlite_path.parent.mkdir(parents=True, exist_ok=True)
            connection = self._connect()
            with connection.cursor() if self._postgres else _SQLiteCursor(connection) as cursor:
                cursor.execute("CREATE TABLE IF NOT EXISTS velvet_site (id INTEGER PRIMARY KEY CHECK (id = 1), state_json TEXT NOT NULL, revision BIGINT NOT NULL)")
                default = json.dumps({"bookmarks": [], "settings": {"title": DEFAULT_TITLE, "icon": ""}}, separators=(",", ":"))
                marker = "%s" if self._postgres else "?"
                cursor.execute(f"INSERT INTO velvet_site (id, state_json, revision) VALUES (1, {marker}, 0) ON CONFLICT (id) DO NOTHING", (default,))
            connection.commit()
        except StorageError:
            raise
        except Exception:
            raise StorageError("Shared storage could not be initialized. Check the server storage configuration.") from None
        finally:
            if connection is not None:
                connection.close()

    def read(self) -> dict:
        connection = None
        try:
            connection = self._connect()
            with connection.cursor() if self._postgres else _SQLiteCursor(connection) as cursor:
                cursor.execute("SELECT state_json, revision FROM velvet_site WHERE id = 1")
                row = cursor.fetchone()
            if row is None:
                raise StorageError("Shared storage has not been initialized.")
            state = json.loads(row[0])
            state["revision"] = row[1]
            try:
                return validate_payload(state)
            except ValidationError:
                raise StorageError("The stored site data is invalid. Restore a valid database backup.") from None
        except StorageError:
            raise
        except Exception:
            raise StorageError("Shared storage could not be read. Check the server storage configuration.") from None
        finally:
            if connection is not None:
                connection.close()

    def save(self, payload: object) -> dict:
        state = validate_payload(payload)
        expected_revision = state["revision"]
        body = json.dumps({"bookmarks": state["bookmarks"], "settings": state["settings"]}, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        connection = None
        try:
            connection = self._connect()
            marker = "%s" if self._postgres else "?"
            with connection.cursor() if self._postgres else _SQLiteCursor(connection) as cursor:
                cursor.execute(f"UPDATE velvet_site SET state_json = {marker}, revision = revision + 1 WHERE id = 1 AND revision = {marker}", (body, expected_revision))
                updated = cursor.rowcount
            if updated != 1:
                connection.rollback()
                raise ConflictError("The wall changed in another tab. Reload the latest data before saving again.")
            connection.commit()
            state["revision"] = expected_revision + 1
            return state
        except StorageError:
            raise
        except Exception:
            raise StorageError("Shared storage could not be saved. Your changes were not confirmed.") from None
        finally:
            if connection is not None:
                connection.close()


class _SQLiteCursor:
    """Give SQLite's cursor the same scoped lifetime as a psycopg cursor."""

    def __init__(self, connection):
        self.cursor = connection.cursor()

    def __enter__(self):
        return self.cursor

    def __exit__(self, exc_type, exc_value, traceback):
        self.cursor.close()


class RenderEnvironmentStore:
    """Persist the shared state in one managed Render service environment variable.

    Reads use Render's management API so saved changes are available immediately
    and after a service restart, without deploying after every admin edit. A
    short cache limits API traffic. This backend is intended for one service
    instance because Render's environment-variable API has no compare-and-swap.
    """

    API_ROOT = "https://api.render.com/v1"
    CACHE_SECONDS = 1.0
    REQUEST_TIMEOUT_SECONDS = 10

    def __init__(self, api_key: str, service_id: str):
        if not isinstance(api_key, str) or not api_key.strip():
            raise ValidationError("RENDER_API_KEY must contain a Render API key.")
        if not isinstance(service_id, str) or not service_id.strip():
            raise ValidationError("RENDER_SERVICE_ID must identify the Render web service.")
        self._api_key = api_key.strip()
        self._service_id = service_id.strip()
        encoded_service = urllib.parse.quote(self._service_id, safe="")
        encoded_key = urllib.parse.quote(RENDER_ENV_VAR_NAME, safe="")
        self._url = f"{self.API_ROOT}/services/{encoded_service}/env-vars/{encoded_key}"
        self._lock = threading.RLock()
        self._cached_json: str | None = None
        self._cached_at = 0.0

    def _request(self, method: str, value: str | None = None) -> bytes | None:
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Accept": "application/json",
        }
        data = None
        if method == "PUT":
            data = json.dumps({"value": value}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self._url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=self.REQUEST_TIMEOUT_SECONDS) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            # A missing SITE_DATA_JSON variable is the expected first-run state.
            if method == "GET" and error.code == 404:
                error.close()
                return None
            error.close()
            raise StorageError("Render environment storage is unavailable. Check the API key permissions and service configuration.") from None
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError, ValueError):
            raise StorageError("Render environment storage is unavailable. Check the API key and network connection.") from None

    @staticmethod
    def _default_state() -> dict:
        return {"bookmarks": [], "settings": {"title": DEFAULT_TITLE, "icon": ""}, "revision": 0}

    def _read_remote(self) -> dict:
        raw = self._request("GET")
        if raw is None:
            state = self._default_state()
        else:
            try:
                result = json.loads(raw.decode("utf-8"))
                if isinstance(result, dict) and isinstance(result.get("envVar"), dict):
                    result = result["envVar"]
                value = result.get("value") if isinstance(result, dict) else None
                if not isinstance(value, str) and isinstance(result, dict):
                    value = result.get("envVarValue")
                if not isinstance(value, str):
                    raise ValueError
                state = json.loads(value)
            except (UnicodeDecodeError, ValueError, TypeError, RecursionError):
                raise StorageError("The saved Render environment data is invalid. Restore a valid SITE_DATA_JSON value.") from None
        try:
            return validate_payload(state)
        except ValidationError:
            raise StorageError("The saved Render environment data is invalid. Restore a valid SITE_DATA_JSON value.") from None

    def initialize(self) -> None:
        # Verify credentials and the current variable before serving requests.
        self.read()

    def read(self) -> dict:
        with self._lock:
            now = time.monotonic()
            if self._cached_json is not None and now - self._cached_at < self.CACHE_SECONDS:
                return json.loads(self._cached_json)
            state = self._read_remote()
            self._cached_json = json.dumps(state, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            self._cached_at = now
            return copy.deepcopy(state)

    def save(self, payload: object) -> dict:
        state = validate_payload(payload)
        expected_revision = state["revision"]
        with self._lock:
            current = self._read_remote()
            if current["revision"] != expected_revision:
                raise ConflictError("The wall changed in another admin tab. Reload the latest data before saving again.")
            state["revision"] = expected_revision + 1
            serialized = json.dumps(state, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            if len(serialized.encode("utf-8")) > MAX_RENDER_ENV_SNAPSHOT_BYTES:
                raise ValidationError("Render environment storage supports a maximum 64 KiB site snapshot. Reduce custom images before saving.")
            self._request("PUT", serialized)
            self._cached_json = serialized
            self._cached_at = time.monotonic()
            return copy.deepcopy(state)
