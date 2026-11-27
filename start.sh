#!/usr/bin/env bash
# GIS to DXF Converter - web workspace (macOS / Linux launcher)
set -e
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then python3 -m venv .venv; fi
. .venv/bin/activate
if [ ! -f .venv/.requirements_installed ]; then
  python -m pip install -r requirements.txt && touch .venv/.requirements_installed
fi
exec python run.py "$@"
