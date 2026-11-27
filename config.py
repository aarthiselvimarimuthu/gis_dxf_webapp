"""
Application configuration for the GIS to DXF web workspace.

Every value can be overridden with an environment variable of the same name.
"""

import os
import secrets

BASE_DIR = os.path.abspath(os.path.dirname(__file__))
INSTANCE_DIR = os.path.join(BASE_DIR, "instance")


def _secret_key():
    """Use SECRET_KEY from the environment, else a key persisted in instance/."""
    env_key = os.environ.get("SECRET_KEY")
    if env_key:
        return env_key
    os.makedirs(INSTANCE_DIR, exist_ok=True)
    key_file = os.path.join(INSTANCE_DIR, "secret.key")
    if not os.path.exists(key_file):
        with open(key_file, "w", encoding="utf-8") as handle:
            handle.write(secrets.token_hex(32))
    with open(key_file, encoding="utf-8") as handle:
        return handle.read().strip()


class Config:
    SECRET_KEY = _secret_key()

    # Where uploaded GIS data and generated DXF files are kept (one folder per workspace).
    WORKSPACE_ROOT = os.environ.get(
        "WORKSPACE_ROOT", os.path.join(INSTANCE_DIR, "workspaces")
    )

    # Maximum size of one upload request (default 1 GB).
    MAX_CONTENT_LENGTH = int(os.environ.get("MAX_UPLOAD_MB", "1024")) * 1024 * 1024

    # Limits for uploaded ZIP archives.
    MAX_ZIP_UNCOMPRESSED_MB = int(os.environ.get("MAX_ZIP_UNCOMPRESSED_MB", "4096"))
    MAX_ZIP_MEMBERS = int(os.environ.get("MAX_ZIP_MEMBERS", "5000"))

    # Workspaces untouched for longer than this are deleted at start-up.
    WORKSPACE_TTL_HOURS = int(os.environ.get("WORKSPACE_TTL_HOURS", "72"))

    # Number of conversions that may run at the same time.
    CONVERSION_WORKERS = int(os.environ.get("CONVERSION_WORKERS", "2"))

    # DXF versions offered in the UI. Every value must be accepted by ezdxf.new().
    DXF_VERSIONS = ["R2000", "R2004", "R2007", "R2010", "R2013", "R2018"]
    DEFAULT_DXF_VERSION = "R2018"
    DEFAULT_ELEVATION_FIELD = "Elevation"

    JSON_SORT_KEYS = False
