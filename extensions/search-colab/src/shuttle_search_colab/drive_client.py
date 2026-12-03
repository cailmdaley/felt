"""Google Drive v3 REST client using the user's own colab-cli OAuth2/ADC credentials.

Uses ``https://www.googleapis.com/auth/drive.file`` (already requested by
``google-colab-cli``) so the plugin can only read and write the folder and
files it created — never the rest of the user's Google Drive.
"""

from __future__ import annotations

import json
import os
import secrets
import urllib.parse
from pathlib import Path
from typing import Any, Protocol

from .config import PluginConfig

DRIVE_API_BASE = "https://www.googleapis.com/drive/v3"
DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3"
FOLDER_MIME = "application/vnd.google-apps.folder"
SQLITE_MIME = "application/x-sqlite3"
JSON_MIME = "application/json"
GZIP_MIME = "application/gzip"
RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024  # 8 MiB (multiple of 256 KiB as required by Drive)


class DriveError(RuntimeError):
    """Raised when a Google Drive API call fails."""


class DriveClientProtocol(Protocol):
    """Minimal Drive interface implemented by DriveClient and test fakes."""

    def get_access_token(self) -> str: ...
    def ensure_root_folder(self) -> str: ...
    def read_manifest(self) -> dict[str, Any]: ...
    def write_manifest(self, manifest: dict[str, Any]) -> dict[str, Any]: ...
    def upload_shard(
        self,
        host: str,
        month: str,
        local_path: Path,
        existing_file_id: str = "",
    ) -> dict[str, Any]: ...
    def download_shard(self, file_id: str, dest_path: Path) -> None: ...
    def delete_file(self, file_id: str) -> None: ...
    def upload_raw_backup(
        self,
        host: str,
        name: str,
        local_gz_path: Path,
    ) -> dict[str, Any]: ...


def _load_authorized_session(auth_provider: str):
    """Return a google.auth AuthorizedSession using colab-cli's credential store."""
    try:
        from colab_cli.auth import AuthProvider, get_credentials
    except ImportError as exc:
        raise DriveError(
            "google-colab-cli is required for Google Drive/Colab auth "
            "(install with: uv tool install google-colab-cli)"
        ) from exc

    provider = AuthProvider.ADC if auth_provider == "adc" else AuthProvider.OAUTH2
    return get_credentials(provider=provider)


class DriveClient:
    """Google Drive v3 client backed by colab-cli's credentials."""

    def __init__(self, cfg: PluginConfig, session: Any = None):
        self.cfg = cfg
        self._session = session
        self._root_folder_id: str = cfg.drive_folder_id
        self._folder_cache: dict[tuple[str, str], str] = {}

    @property
    def session(self):
        if self._session is None:
            self._session = _load_authorized_session(self.cfg.auth_provider)
        return self._session

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        h: dict[str, str] = {}
        if self.cfg.drive_quota_project:
            h["x-goog-user-project"] = self.cfg.drive_quota_project
        if extra:
            h.update(extra)
        return h

    def _request(self, method: str, url: str, **kwargs: Any):
        headers = self._headers(kwargs.pop("headers", None))
        resp = self.session.request(method, url, headers=headers, **kwargs)
        if resp.status_code >= 400:
            detail = resp.text[:500]
            if resp.status_code == 403 and "quota project" in detail.lower():
                raise DriveError(
                    "Google Drive API requires a GCP quota project: set "
                    "`options.drive_quota_project` in search.json (or "
                    "`SHUTTLE_COLAB_DRIVE_QUOTA_PROJECT`, or `gcloud config set project <id>`) "
                    f"with the Google Drive API enabled. Raw error: {detail}"
                )
            raise DriveError(f"Drive API {method} {url} failed ({resp.status_code}): {detail}")
        return resp

    def get_access_token(self) -> str:
        """Return a fresh short-lived OAuth2 access token (never the refresh token)."""
        from google.auth.transport.requests import Request

        creds = self.session.credentials
        if not creds.valid or not creds.token:
            creds.refresh(Request())
        if not creds.token:
            raise DriveError("failed to obtain short-lived Drive access token")
        return str(creds.token)

    def about(self) -> dict[str, Any]:
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/about",
            params={"fields": "user(emailAddress),storageQuota"},
            timeout=30,
        )
        return resp.json()

    def _find_child(self, name: str, parent_id: str | None = None, mime_type: str | None = None) -> dict[str, Any] | None:
        escaped = name.replace("\\", "\\\\").replace("'", "\\'")
        clauses = [f"name = '{escaped}'", "trashed = false"]
        if parent_id:
            clauses.append(f"'{parent_id}' in parents")
        else:
            clauses.append("'root' in parents")
        if mime_type:
            clauses.append(f"mimeType = '{mime_type}'")
        q = " and ".join(clauses)
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/files",
            params={
                "q": q,
                "pageSize": 5,
                "fields": "files(id,name,mimeType,md5Checksum,size,modifiedTime)",
                "orderBy": "modifiedTime desc",
            },
            timeout=30,
        )
        files = resp.json().get("files") or []
        return files[0] if files else None

    def ensure_folder(self, name: str, parent_id: str | None = None) -> str:
        cache_key = (parent_id or "root", name)
        if cache_key in self._folder_cache:
            return self._folder_cache[cache_key]
        existing = self._find_child(name, parent_id=parent_id, mime_type=FOLDER_MIME)
        if existing:
            self._folder_cache[cache_key] = existing["id"]
            return existing["id"]
        meta: dict[str, Any] = {"name": name, "mimeType": FOLDER_MIME}
        if parent_id:
            meta["parents"] = [parent_id]
        resp = self._request(
            "POST",
            f"{DRIVE_API_BASE}/files",
            params={"fields": "id,name"},
            json=meta,
            timeout=30,
        )
        folder_id = resp.json()["id"]
        self._folder_cache[cache_key] = folder_id
        return folder_id

    def ensure_root_folder(self) -> str:
        if self._root_folder_id:
            return self._root_folder_id
        self._root_folder_id = self.ensure_folder(self.cfg.drive_folder, parent_id=None)
        return self._root_folder_id

    def _upload_simple(
        self,
        data: bytes,
        name: str,
        parent_id: str,
        mime_type: str,
        existing_file_id: str = "",
    ) -> dict[str, Any]:
        fields = "id,name,md5Checksum,size,modifiedTime"
        if existing_file_id:
            resp = self._request(
                "PATCH",
                f"{DRIVE_UPLOAD_BASE}/files/{urllib.parse.quote(existing_file_id)}",
                params={"uploadType": "media", "fields": fields},
                headers={"Content-Type": mime_type},
                data=data,
                timeout=120,
            )
            return resp.json()

        boundary = f"===shuttle_colab_boundary_{secrets.token_hex(16)}==="
        meta = json.dumps({"name": name, "parents": [parent_id]}).encode("utf-8")
        body = (
            f"--{boundary}\r\n"
            "Content-Type: application/json; charset=UTF-8\r\n\r\n"
        ).encode("utf-8") + meta + (
            f"\r\n--{boundary}\r\n"
            f"Content-Type: {mime_type}\r\n\r\n"
        ).encode("utf-8") + data + f"\r\n--{boundary}--\r\n".encode("utf-8")
        resp = self._request(
            "POST",
            f"{DRIVE_UPLOAD_BASE}/files",
            params={"uploadType": "multipart", "fields": fields},
            headers={"Content-Type": f"multipart/related; boundary={boundary}"},
            data=body,
            timeout=120,
        )
        return resp.json()

    def upload_file(
        self,
        local_path: Path,
        name: str,
        parent_id: str,
        mime_type: str,
        existing_file_id: str = "",
    ) -> dict[str, Any]:
        total = local_path.stat().st_size
        if total <= 4 * 1024 * 1024:
            return self._upload_simple(
                local_path.read_bytes(), name, parent_id, mime_type, existing_file_id
            )

        fields = "id,name,md5Checksum,size,modifiedTime"
        if existing_file_id:
            init_method = "PATCH"
            init_url = f"{DRIVE_UPLOAD_BASE}/files/{urllib.parse.quote(existing_file_id)}"
            init_meta: dict[str, Any] = {}
        else:
            init_method = "POST"
            init_url = f"{DRIVE_UPLOAD_BASE}/files"
            init_meta = {"name": name, "parents": [parent_id]}

        init_resp = self._request(
            init_method,
            init_url,
            params={"uploadType": "resumable", "fields": fields},
            headers={
                "X-Upload-Content-Type": mime_type,
                "X-Upload-Content-Length": str(total),
            },
            json=init_meta,
            timeout=60,
        )
        upload_uri = init_resp.headers.get("Location")
        if not upload_uri:
            raise DriveError("Drive resumable upload did not return Location header")

        offset = 0
        with open(local_path, "rb") as f:
            while offset < total:
                chunk = f.read(RESUMABLE_CHUNK_BYTES)
                if not chunk:
                    break
                end = offset + len(chunk) - 1
                resp = self.session.request(
                    "PUT",
                    upload_uri,
                    headers=self._headers(
                        {
                            "Content-Type": mime_type,
                            "Content-Length": str(len(chunk)),
                            "Content-Range": f"bytes {offset}-{end}/{total}",
                        }
                    ),
                    data=chunk,
                    timeout=300,
                )
                if resp.status_code in (200, 201):
                    return resp.json()
                if resp.status_code == 308:
                    offset = end + 1
                    continue
                raise DriveError(
                    f"Drive resumable chunk upload failed ({resp.status_code}): {resp.text[:400]}"
                )
        raise DriveError(f"Drive resumable upload ended unexpectedly for {local_path}")

    def read_manifest(self) -> dict[str, Any]:
        root_id = self.ensure_root_folder()
        existing = self._find_child("manifest.json", parent_id=root_id)
        if not existing:
            return {"version": 1, "updated_at": "", "hosts": {}}
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/files/{urllib.parse.quote(existing['id'])}",
            params={"alt": "media"},
            timeout=60,
        )
        data = resp.json()
        if not isinstance(data, dict):
            return {"version": 1, "updated_at": "", "hosts": {}}
        data.setdefault("version", 1)
        data.setdefault("hosts", {})
        data["_drive_manifest_id"] = existing["id"]
        return data

    def write_manifest(self, manifest: dict[str, Any]) -> dict[str, Any]:
        root_id = self.ensure_root_folder()
        existing_id = manifest.get("_drive_manifest_id", "")
        if not existing_id:
            existing = self._find_child("manifest.json", parent_id=root_id)
            if existing:
                existing_id = existing["id"]
        clean = {k: v for k, v in manifest.items() if not k.startswith("_")}
        payload = (json.dumps(clean, indent=2) + "\n").encode("utf-8")
        meta = self._upload_simple(
            payload, "manifest.json", root_id, JSON_MIME, existing_file_id=existing_id
        )
        manifest["_drive_manifest_id"] = meta["id"]
        return meta

    def upload_shard(
        self,
        host: str,
        month: str,
        local_path: Path,
        existing_file_id: str = "",
    ) -> dict[str, Any]:
        root_id = self.ensure_root_folder()
        shards_id = self.ensure_folder("shards", parent_id=root_id)
        host_id = self.ensure_folder(host, parent_id=shards_id)
        filename = f"{month}.sqlite"
        if not existing_file_id:
            existing = self._find_child(filename, parent_id=host_id)
            if existing:
                existing_file_id = existing["id"]
        return self.upload_file(
            local_path, filename, host_id, SQLITE_MIME, existing_file_id=existing_file_id
        )

    def download_shard(self, file_id: str, dest_path: Path) -> None:
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/files/{urllib.parse.quote(file_id)}",
            params={"alt": "media"},
            stream=True,
            timeout=300,
        )
        tmp = dest_path.with_suffix(".sqlite.tmp")
        try:
            with open(tmp, "wb") as out:
                for chunk in resp.iter_content(chunk_size=1 << 20):
                    if chunk:
                        out.write(chunk)
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, dest_path)
        except Exception:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass
            raise

    def delete_file(self, file_id: str) -> None:
        if not file_id:
            return
        self._request(
            "DELETE",
            f"{DRIVE_API_BASE}/files/{urllib.parse.quote(file_id)}",
            timeout=60,
        )

    def upload_raw_backup(
        self,
        host: str,
        name: str,
        local_gz_path: Path,
    ) -> dict[str, Any]:
        root_id = self.ensure_root_folder()
        raw_id = self.ensure_folder("raw-transcripts", parent_id=root_id)
        host_id = self.ensure_folder(host, parent_id=raw_id)
        existing = self._find_child(name, parent_id=host_id)
        existing_id = existing["id"] if existing else ""
        return self.upload_file(
            local_gz_path, name, host_id, GZIP_MIME, existing_file_id=existing_id
        )
