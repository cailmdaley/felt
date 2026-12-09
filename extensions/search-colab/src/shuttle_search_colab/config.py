"""Configuration resolution for shuttle-search-colab.

Settings are merged in order (highest priority first):
1. Per-request ``config`` object forwarded from Shuttle's ``search.json`` ``options``
2. Environment variables (``SHUTTLE_COLAB_*``)
3. Defaults
"""

from __future__ import annotations

import configparser
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping


def _default_cache_dir() -> str:
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    if xdg:
        return str(Path(xdg).expanduser() / "shuttle-search-colab")
    return str(Path.home() / ".cache" / "shuttle-search-colab")


def _parse_bool(value: Any, default: bool) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    s = str(value).strip().lower()
    if s in ("1", "true", "yes", "on"):
        return True
    if s in ("0", "false", "no", "off"):
        return False
    return default


def _parse_int(value: Any, default: int) -> int:
    if value is None or value == "":
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _detect_gcloud_project() -> str:
    """Return active gcloud core/project from env or ~/.config/gcloud (no subprocess)."""
    for env_key in ("GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_CLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT"):
        v = os.environ.get(env_key, "").strip()
        if v:
            return v
    try:
        gcloud_dir = Path(os.environ.get("CLOUDSDK_CONFIG") or (Path.home() / ".config" / "gcloud")).expanduser()
        active_file = gcloud_dir / "active_config"
        active_name = active_file.read_text(encoding="utf-8").strip() if active_file.exists() else "default"
        cfg_file = gcloud_dir / "configurations" / f"config_{active_name or 'default'}"
        if cfg_file.exists():
            cp = configparser.ConfigParser()
            cp.read(cfg_file, encoding="utf-8")
            val = cp.get("core", "project", fallback="").strip()
            if val:
                return val
    except Exception:
        pass
    return ""


@dataclass(frozen=True)
class PluginConfig:
    backend_name: str = "colab"
    # Colab runtime settings
    colab_bin: str = "colab"
    auth_provider: str = "oauth2"  # "oauth2" or "adc"
    session_name: str = "shuttle-transcript-search"
    high_mem: bool = False
    idle_timeout_seconds: int = 1800  # 30 minutes
    max_runtime_seconds: int = 21600  # 6 hours (well below Colab's 24h ceiling)
    exec_timeout_seconds: int = 120
    # Drive storage settings
    drive_mode: str = "api"  # "api" (headless Drive v3, default) or "mount" (colab drivemount)
    drive_folder: str = "shuttle-transcript-search"
    drive_folder_id: str = ""  # optional explicit Drive folder ID
    drive_quota_project: str = ""  # required for Drive v3 with Cloud SDK OAuth client
    drive_mount_path: str = "/content/drive"
    copy_from_mount: bool = False
    # Local cache and staging
    cache_dir: str = ""
    manifest_cache_ttl_seconds: int = 300
    drive_upload_min_interval_seconds: int = 0
    download_workers: int = 4

    @property
    def cache_path(self) -> Path:
        return Path(self.cache_dir or _default_cache_dir()).expanduser()

    @property
    def colab_config_path(self) -> Path:
        return self.cache_path / "colab-sessions.json"

    @property
    def runtime_state_path(self) -> Path:
        return self.cache_path / "runtime-state.json"

    @property
    def runtime_lock_path(self) -> Path:
        return self.cache_path / "runtime.lock"

    @property
    def store_lock_path(self) -> Path:
        return self.cache_path / "store.lock"

    @property
    def staging_dir(self) -> Path:
        return self.cache_path / "staging"

    @property
    def kernel_socket_path(self) -> Path:
        return self.cache_path / "kernel.sock"

    @property
    def manifest_cache_path(self) -> Path:
        return self.cache_path / "manifest-cache.json"

    def ensure_cache_dir(self) -> Path:
        p = self.cache_path
        p.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(p, 0o700)
        except OSError:
            pass
        return p


def load_config(
    raw_config: Mapping[str, Any] | None = None,
    env: Mapping[str, str] | None = None,
) -> PluginConfig:
    cfg = dict(raw_config or {})
    e = os.environ if env is None else env

    def pick(key: str, env_key: str, default: Any) -> Any:
        if key in cfg and cfg[key] is not None and cfg[key] != "":
            return cfg[key]
        if env_key in e and e[env_key].strip() != "":
            return e[env_key].strip()
        return default

    auth_provider = str(pick("auth_provider", "SHUTTLE_COLAB_AUTH", "oauth2")).strip().lower()
    if auth_provider not in ("oauth2", "adc"):
        raise ValueError(f"unsupported auth_provider {auth_provider!r} (want 'oauth2' or 'adc')")

    drive_mode = str(pick("drive_mode", "SHUTTLE_COLAB_DRIVE_MODE", "api")).strip().lower()
    if drive_mode not in ("api", "mount"):
        raise ValueError(f"unsupported drive_mode {drive_mode!r} (want 'api' or 'mount')")

    quota_project = str(pick("drive_quota_project", "SHUTTLE_COLAB_DRIVE_QUOTA_PROJECT", "")).strip()
    if not quota_project and drive_mode == "api":
        quota_project = _detect_gcloud_project()

    cache_dir = str(pick("cache_dir", "SHUTTLE_COLAB_CACHE_DIR", "")).strip() or _default_cache_dir()

    return PluginConfig(
        backend_name=str(pick("backend_name", "SHUTTLE_COLAB_BACKEND_NAME", "colab")).strip() or "colab",
        colab_bin=str(pick("colab_bin", "SHUTTLE_COLAB_BIN", "colab")).strip() or "colab",
        auth_provider=auth_provider,
        session_name=str(pick("session_name", "SHUTTLE_COLAB_SESSION", "shuttle-transcript-search")).strip(),
        high_mem=_parse_bool(pick("high_mem", "SHUTTLE_COLAB_HIGH_MEM", False), False),
        idle_timeout_seconds=max(0, _parse_int(pick("idle_timeout_seconds", "SHUTTLE_COLAB_IDLE_TIMEOUT", 1800), 1800)),
        max_runtime_seconds=max(60, _parse_int(pick("max_runtime_seconds", "SHUTTLE_COLAB_MAX_RUNTIME", 21600), 21600)),
        exec_timeout_seconds=max(10, _parse_int(pick("exec_timeout_seconds", "SHUTTLE_COLAB_EXEC_TIMEOUT", 120), 120)),
        drive_mode=drive_mode,
        drive_folder=str(pick("drive_folder", "SHUTTLE_COLAB_DRIVE_FOLDER", "shuttle-transcript-search")).strip(),
        drive_folder_id=str(pick("drive_folder_id", "SHUTTLE_COLAB_DRIVE_FOLDER_ID", "")).strip(),
        drive_quota_project=quota_project,
        drive_mount_path=str(pick("drive_mount_path", "SHUTTLE_COLAB_DRIVE_MOUNT_PATH", "/content/drive")).strip(),
        copy_from_mount=_parse_bool(pick("copy_from_mount", "SHUTTLE_COLAB_COPY_FROM_MOUNT", False), False),
        cache_dir=cache_dir,
        manifest_cache_ttl_seconds=max(0, _parse_int(pick("manifest_cache_ttl_seconds", "SHUTTLE_COLAB_MANIFEST_TTL", 300), 300)),
        drive_upload_min_interval_seconds=max(
            0, _parse_int(pick("drive_upload_min_interval_seconds", "SHUTTLE_COLAB_UPLOAD_MIN_INTERVAL", 0), 0)
        ),
        download_workers=max(1, min(16, _parse_int(pick("download_workers", "SHUTTLE_COLAB_DOWNLOAD_WORKERS", 4), 4))),
    )
