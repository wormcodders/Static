"""Web server for the Velvet bookmark wall and its shared site database."""

from __future__ import annotations

import argparse
import hmac
import html
import json
import mimetypes
import os
import posixpath
import secrets
import threading
import time
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from storage import ConflictError, RenderEnvironmentStore, SiteStore, StorageError, ValidationError


ROOT = Path(__file__).resolve().parent
SESSION_COOKIE = "velvet_admin"
SESSION_LIFETIME = 12 * 60 * 60
MAX_LOGIN_BODY = 8 * 1024
MAX_SITE_BODY = 8 * 1024 * 1024
MAX_FAILED_LOGINS = 5
LOCKOUT_SECONDS = 60
SESSIONS: dict[str, float] = {}
FAILURES: dict[str, tuple[int, float]] = {}
STATE_LOCK = threading.Lock()


def load_env_file() -> None:
    """Load KEY=value lines as defaults without overriding the process environment."""
    env_file = ROOT / ".env"
    if not env_file.is_file():
        return
    for raw_line in env_file.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key and key not in os.environ:
            os.environ[key] = value


load_env_file()
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "")
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "false").strip().lower() in {"1", "true", "yes", "on"}

if len(ADMIN_PASSWORD) < 8:
    raise SystemExit("Set ADMIN_PASSWORD to at least 8 characters in .env before starting the server.")


class VelvetServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    store: SiteStore


class VelvetHandler(BaseHTTPRequestHandler):
    server_version = "Velvet"
    sys_version = ""

    def log_message(self, format: str, *args: object) -> None:
        # Keep access logs useful without ever logging request bodies or passwords.
        super().log_message(format, *args)

    def _path(self) -> str:
        decoded = unquote(urlsplit(self.path).path).replace("\\", "/")
        # Win32 ignores trailing spaces and dots in path components. Normalize
        # them before both route checks and filesystem access so /admin./ cannot
        # bypass the protected route while resolving to the admin directory.
        decoded = "/".join(part.rstrip(" .") for part in decoded.split("/"))
        return posixpath.normpath("/" + decoded.lstrip("/"))

    def _headers(self, path: str = "") -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' data: https://s.wordpress.com https://*.wp.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'")
        route = path.casefold()
        if route in {"/", "/index.html", "/app.js", "/styles.css", "/admin", "/api/site"} or route.startswith("/admin/") or route.startswith("/assets/"):
            self.send_header("Cache-Control", "no-store")

    def _respond(self, status: int, body: bytes = b"", *, content_type: str = "text/plain; charset=utf-8", headers: dict[str, str] | None = None, head_only: bool = False, path: str = "") -> None:
        self.send_response(status)
        self._headers(path)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if not head_only and body:
            self.wfile.write(body)

    def _redirect(self, location: str, *, head_only: bool = False, path: str = "", headers: dict[str, str] | None = None) -> None:
        response_headers = {"Location": location}
        response_headers.update(headers or {})
        self._respond(303, b"", headers=response_headers, head_only=head_only, path=path)

    def _json(self, status: int, value: dict, *, path: str, head_only: bool = False) -> None:
        body = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self._respond(status, body, content_type="application/json; charset=utf-8", path=path, head_only=head_only)

    def _save_site(self, path: str) -> None:
        if not self._authenticated():
            self._json(401, {"error": "Your admin session expired. Sign in again before saving."}, path=path)
            return
        if not self._same_origin_post() or self.headers.get_content_type() != "application/json":
            self._json(403, {"error": "Save changes from this site's admin dashboard."}, path=path)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if not 0 < length <= MAX_SITE_BODY or self.headers.get("Transfer-Encoding"):
            self._json(413, {"error": "The site data is too large or the request length is invalid."}, path=path)
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError):
            self._json(400, {"error": "Send valid site data."}, path=path)
            return
        try:
            state = self.server.store.save(payload)
        except ConflictError:
            self._json(409, {"error": "The wall changed in another admin tab. The latest version has been loaded; review it and try again."}, path=path)
        except ValidationError as error:
            self._json(400, {"error": str(error)}, path=path)
        except StorageError:
            self._json(503, {"error": "Shared storage is unavailable. Your changes were not confirmed; try again."}, path=path)
        except Exception:
            self._json(500, {"error": "The server hit an unexpected error while saving."}, path=path)
        else:
            self._json(200, state, path=path)

    def _session_token(self) -> str | None:
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
            token = cookie[SESSION_COOKIE].value if SESSION_COOKIE in cookie else None
        except Exception:
            return None
        if not token:
            return None
        now = time.time()
        with STATE_LOCK:
            expires_at = SESSIONS.get(token)
            if expires_at is None:
                return None
            if expires_at <= now:
                SESSIONS.pop(token, None)
                return None
        return token

    def _authenticated(self) -> bool:
        return self._session_token() is not None

    def _login_page(self, *, status: int = 200, message: str = "", head_only: bool = False) -> None:
        template = (ROOT / "admin" / "login.html").read_text(encoding="utf-8")
        body = template.replace("__ERROR__", html.escape(message)).encode("utf-8")
        self._respond(status, body, content_type="text/html; charset=utf-8", head_only=head_only, path="/admin/login")

    def _read_form(self) -> dict[str, list[str]] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None
        if length < 0 or length > MAX_LOGIN_BODY:
            return None
        content_type = self.headers.get_content_type()
        if content_type != "application/x-www-form-urlencoded":
            return None
        raw = self.rfile.read(length)
        try:
            return parse_qs(raw.decode("utf-8"), keep_blank_values=True, max_num_fields=20)
        except (UnicodeDecodeError, ValueError):
            return None

    def _same_origin_post(self) -> bool:
        if self.headers.get("Sec-Fetch-Site", "").lower() == "cross-site":
            return False
        origin = self.headers.get("Origin")
        return not origin or urlsplit(origin).netloc.lower() == self.headers.get("Host", "").lower()

    def _locked_until(self, address: str) -> float:
        now = time.time()
        with STATE_LOCK:
            count, blocked_until = FAILURES.get(address, (0, 0.0))
            if blocked_until > now:
                return blocked_until
            if blocked_until:
                FAILURES.pop(address, None)
        return 0.0

    def _record_failure(self, address: str) -> None:
        now = time.time()
        with STATE_LOCK:
            count, blocked_until = FAILURES.get(address, (0, 0.0))
            if blocked_until > now:
                return
            count += 1
            FAILURES[address] = (0, now + LOCKOUT_SECONDS) if count >= MAX_FAILED_LOGINS else (count, 0.0)

    def _serve_static(self, path: str, *, head_only: bool = False) -> None:
        relative = "index.html" if path == "/" else path.lstrip("/")
        if any(":" in part for part in relative.split("/")):
            self._respond(404, b"Not found", path=path, head_only=head_only)
            return
        if path.endswith("/") and path != "/":
            relative += "index.html"
        # Only publish the app's static assets. In particular, never serve a
        # database, source file, export, or configuration from the project root.
        allowed = relative in {"index.html", "app.js", "styles.css", "admin/index.html"}
        allowed_asset = relative.startswith("assets/") and Path(relative).suffix.lower() in {".css", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico", ".woff", ".woff2"}
        if not (allowed or allowed_asset):
            self._respond(404, b"Not found", path=path, head_only=head_only)
            return
        file_path = (ROOT / relative).resolve()
        try:
            file_path.relative_to(ROOT)
        except ValueError:
            self._respond(404, b"Not found", path=path, head_only=head_only)
            return
        if any(part.startswith(".") for part in Path(relative).parts) or not file_path.is_file():
            self._respond(404, b"Not found", path=path, head_only=head_only)
            return
        explicit_types = {
            ".html": "text/html",
            ".css": "text/css",
            ".js": "text/javascript",
            ".svg": "image/svg+xml",
        }
        content_type = explicit_types.get(file_path.suffix.lower()) or mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in {"application/javascript", "application/json"}:
            content_type += "; charset=utf-8"
        try:
            body = file_path.read_bytes()
        except OSError:
            self._respond(404, b"Not found", path=path, head_only=head_only)
            return
        self._respond(200, body, content_type=content_type, head_only=head_only, path=path)

    def _dispatch_get(self, *, head_only: bool = False) -> None:
        path = self._path()
        route = path.casefold()
        if route == "/api/site":
            try:
                self._json(200, self.server.store.read(), path=path, head_only=head_only)
            except StorageError:
                self._json(503, {"error": "The shared wall could not be loaded. Please try again."}, path=path, head_only=head_only)
            except Exception:
                self._json(500, {"error": "The server hit an unexpected error while loading the wall."}, path=path, head_only=head_only)
            return
        if route in {"/admin/login", "/admin/login/", "/admin/login.html"}:
            self._login_page(head_only=head_only)
            return
        if route == "/admin":
            if not self._authenticated():
                self._redirect("/admin/login", head_only=head_only, path=path)
                return
            # _path() deliberately normalizes trailing slashes, so serve the
            # index here instead of redirecting authenticated users to /admin/
            # and back to /admin forever.
            path = "/admin/"
            route = "/admin/"
        if route.startswith("/admin/") and not self._authenticated():
            self._redirect("/admin/login", head_only=head_only, path=path)
            return
        self._serve_static(path, head_only=head_only)

    def do_GET(self) -> None:
        self._dispatch_get()

    def do_HEAD(self) -> None:
        self._dispatch_get(head_only=True)

    def do_POST(self) -> None:
        path = self._path()
        route = path.casefold()
        if route == "/admin/api/site":
            self._save_site(path)
            return
        if route not in {"/admin/login", "/admin/logout"}:
            self._respond(404, b"Not found", path=path)
            return
        if not self._same_origin_post():
            self._respond(403, b"This form must be submitted from this site.", path=path)
            return
        form = self._read_form()
        if form is None:
            self._respond(400, b"Invalid form submission.", path=path)
            return
        if route == "/admin/login":
            address = self.client_address[0]
            blocked_until = self._locked_until(address)
            if blocked_until:
                retry = max(1, int(blocked_until - time.time()))
                self._respond(429, f"Too many attempts. Try again in {retry} seconds.".encode("utf-8"), headers={"Retry-After": str(retry)}, path=path)
                return
            submitted = form.get("password", [""])[0]
            if not hmac.compare_digest(submitted.encode("utf-8"), ADMIN_PASSWORD.encode("utf-8")):
                self._record_failure(address)
                self._login_page(status=401, message="That password didn’t match. Try again.")
                return
            with STATE_LOCK:
                FAILURES.pop(address, None)
                now = time.time()
                for token, expiry in list(SESSIONS.items()):
                    if expiry <= now:
                        SESSIONS.pop(token, None)
                token = secrets.token_urlsafe(32)
                SESSIONS[token] = now + SESSION_LIFETIME
            cookie = f"{SESSION_COOKIE}={token}; Path=/admin; Max-Age={SESSION_LIFETIME}; HttpOnly; SameSite=Strict"
            if COOKIE_SECURE:
                cookie += "; Secure"
            self._redirect("/admin/", path=path, headers={"Set-Cookie": cookie})
            return
        if not self._authenticated():
            self._redirect("/admin/login", path=path)
            return
        token = self._session_token()
        if token:
            with STATE_LOCK:
                SESSIONS.pop(token, None)
        expired = f"{SESSION_COOKIE}=; Path=/admin; Max-Age=0; HttpOnly; SameSite=Strict"
        if COOKIE_SECURE:
            expired += "; Secure"
        self._redirect("/admin/login", path=path, headers={"Set-Cookie": expired})

    def do_PUT(self) -> None:
        self._respond(405, b"Method not allowed", headers={"Allow": "GET, HEAD, POST"}, path=self._path())

    do_DELETE = do_PUT
    do_PATCH = do_PUT


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve the Velvet bookmark wall with a password-protected admin route.")
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"), help="Interface to bind (default: 0.0.0.0)")
    args = parser.parse_args()
    try:
        port = int(os.environ["PORT"])
    except (KeyError, ValueError):
        raise SystemExit("Set PORT to an integer from 1 to 65535 in .env before starting the server.") from None
    if not 1 <= port <= 65535:
        raise SystemExit("Set PORT to an integer from 1 to 65535 in .env before starting the server.")

    database_url = os.environ.get("DATABASE_URL", "").strip()
    render_api_key = os.environ.get("RENDER_API_KEY", "").strip()
    render_service_id = os.environ.get("RENDER_SERVICE_ID", "").strip()
    sqlite_path = Path(os.environ.get("SQLITE_PATH", "data/velvet.sqlite3"))
    if render_api_key and not render_service_id:
        raise SystemExit("RENDER_SERVICE_ID is required with RENDER_API_KEY. Render supplies it automatically to web services.")
    if render_api_key and database_url:
        raise SystemExit("Choose one shared storage backend: unset DATABASE_URL to use Render environment storage, or unset RENDER_API_KEY to use PostgreSQL.")
    if os.environ.get("RENDER", "").lower() == "true" and not render_api_key and not database_url and not sqlite_path.is_absolute():
        raise SystemExit("On Render, set DATABASE_URL for a persistent Postgres database, or set SQLITE_PATH to a file on an attached persistent disk. Refusing ephemeral local storage.")
    if not sqlite_path.is_absolute():
        sqlite_path = ROOT / sqlite_path
    try:
        if render_api_key:
            store = RenderEnvironmentStore(render_api_key, render_service_id)
        else:
            store = SiteStore(database_url=database_url, sqlite_path=sqlite_path)
        store.initialize()
    except (StorageError, ValueError):
        raise SystemExit("Could not initialize shared storage. Check RENDER_API_KEY and its service environment read/write permissions, DATABASE_URL (and install requirements.txt), or SQLITE_PATH permissions. No credentials were logged.") from None
    server = VelvetServer((args.host, port), VelvetHandler)
    server.store = store
    print(f"Velvet is running at http://{args.host}:{port}/")
    print("The admin dashboard is password protected at /admin.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Velvet.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
