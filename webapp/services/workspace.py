"""
Workspace storage.

Each browser session gets its own workspace folder:

    instance/workspaces/<workspace_id>/
        manifest.json                 dataset list + status (survives server restarts)
        datasets/<dataset_id>/        uploaded GIS files (a shapefile keeps all its sidecars)
        output/<dataset_id>/          generated DXF + preview caches
        staging/                      temporary area while an upload is unpacked

Uploads are grouped into *datasets*: one .shp with its .shx/.dbf/.prj/.cpg/...,
one .gpkg, or one .geojson/.json. ZIP archives are unpacked first.
"""

import json
import os
import re
import shutil
import threading
import time
import uuid
import zipfile

from flask import current_app, session

MAIN_EXTENSIONS = {
    ".shp": "Shapefile",
    ".gpkg": "GeoPackage",
    ".geojson": "GeoJSON",
    ".json": "GeoJSON",
}

# Files that travel with a .shp (".shp.xml" is handled separately).
SHAPEFILE_SIDECARS = {".shx", ".dbf", ".prj", ".cpg", ".qmd", ".sbn", ".sbx", ".qix", ".fix", ".aih", ".ain", ".atx"}
SHAPEFILE_REQUIRED = (".shx", ".dbf")

_WORKSPACE_ID = re.compile(r"^[0-9a-f]{32}$")
_registry = {}
_registry_lock = threading.Lock()


# ------------------------------------------------------------------
# helpers
# ------------------------------------------------------------------

def safe_filename(name):
    """Keep the user's file name (spaces included - the converter uses it as the
    DXF layer name) but strip any path and characters that are unsafe on disk."""
    name = str(name or "").replace("\\", "/").split("/")[-1]
    name = re.sub(r"[^\w\-. ()\[\]&+,@#]", "_", name, flags=re.UNICODE)
    name = name.strip().lstrip(".")
    return name[:180] or "file"


def _split_ext(filename):
    lower = filename.lower()
    if lower.endswith(".shp.xml"):
        return filename[: -len(".shp.xml")], ".shp.xml"
    stem, ext = os.path.splitext(filename)
    return stem, ext.lower()


def _now():
    return time.time()


# ------------------------------------------------------------------
# Workspace
# ------------------------------------------------------------------

class Workspace:
    def __init__(self, workspace_id, root):
        self.id = workspace_id
        self.root = root
        self.lock = threading.RLock()
        self.datasets = {}
        self.order = []
        self.created = _now()
        self.generation = 0          # bumped on reset so stale jobs can detect it
        os.makedirs(self.datasets_dir, exist_ok=True)
        os.makedirs(self.output_root, exist_ok=True)
        self._load()

    # paths -----------------------------------------------------------
    @property
    def manifest_path(self):
        return os.path.join(self.root, "manifest.json")

    @property
    def datasets_dir(self):
        return os.path.join(self.root, "datasets")

    @property
    def output_root(self):
        return os.path.join(self.root, "output")

    def dataset_dir(self, dataset_id):
        return os.path.join(self.datasets_dir, dataset_id)

    def output_dir(self, dataset_id):
        return os.path.join(self.output_root, dataset_id)

    def main_path(self, dataset):
        return os.path.join(self.dataset_dir(dataset["id"]), dataset["main_file"])

    # persistence -----------------------------------------------------
    def _load(self):
        if not os.path.exists(self.manifest_path):
            return
        try:
            with open(self.manifest_path, encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, ValueError):
            return
        self.created = data.get("created", self.created)
        for dataset in data.get("datasets", []):
            # A job that was running when the server stopped will never finish.
            if dataset.get("status") in ("inspecting", "queued", "converting"):
                dataset["status"] = "failed" if dataset.get("info") else "invalid"
                dataset["message"] = "Interrupted by a server restart - run it again."
            self.datasets[dataset["id"]] = dataset
            self.order.append(dataset["id"])

    def save(self):
        with self.lock:
            payload = {
                "id": self.id,
                "created": self.created,
                "updated": _now(),
                "datasets": [self.datasets[i] for i in self.order if i in self.datasets],
            }
            tmp = self.manifest_path + ".tmp"
            try:
                with open(tmp, "w", encoding="utf-8") as handle:
                    json.dump(payload, handle, default=str)
                os.replace(tmp, self.manifest_path)
            except OSError:
                pass  # workspace folder was removed by a reset

    # datasets --------------------------------------------------------
    def get(self, dataset_id):
        return self.datasets.get(dataset_id)

    def update(self, dataset_id, **changes):
        with self.lock:
            dataset = self.datasets.get(dataset_id)
            if dataset is None:
                return None
            dataset.update(changes)
            dataset["updated"] = _now()
            self.save()
            return dataset

    def add(self, dataset):
        with self.lock:
            self.datasets[dataset["id"]] = dataset
            self.order.append(dataset["id"])
            self.save()

    def remove(self, dataset_id):
        with self.lock:
            self.datasets.pop(dataset_id, None)
            if dataset_id in self.order:
                self.order.remove(dataset_id)
            shutil.rmtree(self.dataset_dir(dataset_id), ignore_errors=True)
            shutil.rmtree(self.output_dir(dataset_id), ignore_errors=True)
            self.save()

    def list(self):
        return [public_dataset(self.datasets[i]) for i in self.order if i in self.datasets]


def public_dataset(dataset):
    """Dataset dict as sent to the browser (logs are fetched separately)."""
    return {k: v for k, v in dataset.items() if k not in ("log",)}


# ------------------------------------------------------------------
# registry / session
# ------------------------------------------------------------------

def init_app(app):
    root = app.config["WORKSPACE_ROOT"]
    ttl = app.config["WORKSPACE_TTL_HOURS"] * 3600
    os.makedirs(root, exist_ok=True)
    now = _now()
    for name in os.listdir(root):
        path = os.path.join(root, name)
        if not os.path.isdir(path):
            continue
        manifest = os.path.join(path, "manifest.json")
        stamp = os.path.getmtime(manifest if os.path.exists(manifest) else path)
        if now - stamp > ttl:
            shutil.rmtree(path, ignore_errors=True)


def _open(workspace_id):
    with _registry_lock:
        workspace = _registry.get(workspace_id)
        if workspace is None:
            root = os.path.join(current_app.config["WORKSPACE_ROOT"], workspace_id)
            workspace = Workspace(workspace_id, root)
            _registry[workspace_id] = workspace
        return workspace


def current_workspace():
    workspace_id = session.get("ws")
    if not workspace_id or not _WORKSPACE_ID.match(workspace_id):
        workspace_id = uuid.uuid4().hex
        session["ws"] = workspace_id
        session.permanent = True
    return _open(workspace_id)


def lookup(workspace_id):
    with _registry_lock:
        return _registry.get(workspace_id)


def reset_workspace(workspace):
    """Delete every file of the workspace and give the browser a fresh one."""
    with workspace.lock:
        workspace.generation += 1
        workspace.datasets.clear()
        workspace.order.clear()
    with _registry_lock:
        _registry.pop(workspace.id, None)
    shutil.rmtree(workspace.root, ignore_errors=True)
    session["ws"] = uuid.uuid4().hex
    return current_workspace()


# ------------------------------------------------------------------
# upload ingestion
# ------------------------------------------------------------------

def _extract_zip(zip_path, target_dir):
    """Unpack a ZIP safely (no absolute paths, no '..', size/count limits)."""
    limit_bytes = current_app.config["MAX_ZIP_UNCOMPRESSED_MB"] * 1024 * 1024
    limit_members = current_app.config["MAX_ZIP_MEMBERS"]
    extracted = []
    with zipfile.ZipFile(zip_path) as archive:
        members = [m for m in archive.infolist() if not m.is_dir()]
        if len(members) > limit_members:
            raise ValueError(f"ZIP has {len(members)} files (limit {limit_members}).")
        if sum(m.file_size for m in members) > limit_bytes:
            raise ValueError("ZIP is too large when unpacked.")
        for member in members:
            parts = [p for p in member.filename.replace("\\", "/").split("/") if p not in ("", ".", "..")]
            if not parts or parts[0].startswith("__MACOSX"):
                continue
            parts = [safe_filename(p) for p in parts]
            destination = os.path.join(target_dir, *parts)
            if not os.path.abspath(destination).startswith(os.path.abspath(target_dir) + os.sep):
                continue
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            with archive.open(member) as source, open(destination, "wb") as sink:
                shutil.copyfileobj(source, sink, 1024 * 1024)
            extracted.append(destination)
    return extracted


def _new_dataset(name, kind, main_file):
    return {
        "id": uuid.uuid4().hex[:12],
        "name": name,
        "kind": kind,
        "main_file": main_file,
        "files": [],
        "size": 0,
        "status": "inspecting",
        "message": "Waiting for inspection...",
        "warnings": [],
        "info": None,
        "output": None,
        "job_id": None,
        "created": _now(),
        "updated": _now(),
    }


def _refresh_files(workspace, dataset):
    folder = workspace.dataset_dir(dataset["id"])
    files = []
    for entry in sorted(os.listdir(folder)):
        full = os.path.join(folder, entry)
        if os.path.isfile(full):
            files.append({"name": entry, "size": os.path.getsize(full), "ext": _split_ext(entry)[1]})
    dataset["files"] = files
    dataset["size"] = sum(f["size"] for f in files)
    if dataset["kind"] == "Shapefile":
        present = {f["ext"] for f in files}
        dataset["missing"] = [ext for ext in SHAPEFILE_REQUIRED + (".prj",) if ext not in present]
    else:
        dataset["missing"] = []


def ingest_upload(workspace, file_storages):
    """
    Save uploaded files, unpack ZIPs, group them into datasets.

    Returns (new_ids, updated_ids, ignored) where ignored is a list of
    {"name": ..., "reason": ...}.
    """
    staging = os.path.join(workspace.root, "staging", uuid.uuid4().hex[:8])
    os.makedirs(staging, exist_ok=True)
    ignored = []

    try:
        for storage in file_storages:
            if not storage or not storage.filename:
                continue
            # Browsers send "folder/sub/file.shp" for dropped folders: keep the
            # sub-folders so equal names from different folders never mix.
            parts = [p for p in str(storage.filename).replace("\\", "/").split("/") if p not in ("", ".", "..")]
            parts = [safe_filename(p) for p in parts[-6:]] or ["file"]
            name = parts[-1]
            destination = os.path.join(staging, *parts)
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            storage.save(destination)
            if name.lower().endswith(".zip"):
                try:
                    _extract_zip(destination, os.path.join(staging, _split_ext(name)[0] + "__zip"))
                except (zipfile.BadZipFile, ValueError) as error:
                    ignored.append({"name": name, "reason": f"Could not unpack ZIP: {error}"})
                os.remove(destination)

        # Index every staged file by (folder, lower-case stem).
        groups = {}
        for folder, _dirs, files in os.walk(staging):
            for filename in files:
                stem, ext = _split_ext(filename)
                groups.setdefault((folder, stem.lower()), []).append((filename, ext))

        new_ids, updated_ids = [], []
        leftovers = []

        with workspace.lock:
            for (folder, _stem), members in sorted(groups.items()):
                exts = {ext for _name, ext in members}
                used = set()
                # GeoPackage / GeoJSON: one dataset per file.
                for filename, ext in members:
                    if ext in (".gpkg", ".geojson", ".json"):
                        dataset = _new_dataset(_split_ext(filename)[0], MAIN_EXTENSIONS[ext], filename)
                        os.makedirs(workspace.dataset_dir(dataset["id"]))
                        shutil.move(os.path.join(folder, filename), workspace.dataset_dir(dataset["id"]))
                        _refresh_files(workspace, dataset)
                        workspace.add(dataset)
                        new_ids.append(dataset["id"])
                        used.add(filename)
                # Shapefile: .shp plus every sidecar with the same stem.
                if ".shp" in exts:
                    shp_name = next(n for n, e in members if e == ".shp")
                    dataset = _new_dataset(_split_ext(shp_name)[0], "Shapefile", shp_name)
                    os.makedirs(workspace.dataset_dir(dataset["id"]))
                    for filename, ext in members:
                        if ext == ".shp" or ext in SHAPEFILE_SIDECARS or ext == ".shp.xml":
                            # Sidecars must share the exact .shp stem (case too) so GDAL finds them.
                            target = shp_name if ext == ".shp" else _split_ext(shp_name)[0] + ext
                            shutil.move(os.path.join(folder, filename), os.path.join(workspace.dataset_dir(dataset["id"]), target))
                            used.add(filename)
                    _refresh_files(workspace, dataset)
                    workspace.add(dataset)
                    new_ids.append(dataset["id"])
                for filename, ext in members:
                    if filename not in used:
                        leftovers.append((folder, filename, ext))

            # Sidecars dropped on their own: attach to an existing shapefile with the same name.
            for folder, filename, ext in leftovers:
                stem = _split_ext(filename)[0]
                if ext in SHAPEFILE_SIDECARS or ext == ".shp.xml":
                    target = None
                    for dataset_id in reversed(workspace.order):
                        candidate = workspace.datasets[dataset_id]
                        if candidate["kind"] == "Shapefile" and candidate["name"].lower() == stem.lower():
                            target = candidate
                            break
                    if target is not None:
                        shutil.move(
                            os.path.join(folder, filename),
                            os.path.join(workspace.dataset_dir(target["id"]), target["name"] + ext),
                        )
                        _refresh_files(workspace, target)
                        target.update(status="inspecting", message="Sidecar added - re-inspecting...", output=None)
                        if target["id"] not in new_ids and target["id"] not in updated_ids:
                            updated_ids.append(target["id"])
                        continue
                    ignored.append({"name": filename, "reason": f"No '{stem}.shp' in this upload or workspace"})
                else:
                    ignored.append({"name": filename, "reason": "Not a supported GIS file (SHP, GPKG, GeoJSON, ZIP)"})
            workspace.save()
        return new_ids, updated_ids, ignored
    finally:
        shutil.rmtree(staging, ignore_errors=True)
