"""
Background jobs: dataset inspection and GIS -> DXF conversion.

The converter reports progress only through its `log` callback, so
ProgressLog listens to those messages (e.g. "Saving DXF...",
"<layer>: 3000 features converted...") and maps them to a percentage.
converter.py itself is not modified.
"""

import gzip
import json
import os
import re
import shutil
import threading
import time
import traceback
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

from ..conversion import XDATA_APP_NAME, convert_gis_to_dxf
from .inspector import inspect_dataset
from .preview import build_dxf_preview

_executor = None
_jobs = OrderedDict()
_jobs_lock = threading.Lock()
_MAX_JOBS = 300


def write_json_gz(path, data):
    """Previews can hold millions of coordinates - store them gzip-compressed."""
    tmp = path + ".tmp"
    with gzip.open(tmp, "wt", encoding="utf-8", compresslevel=5) as handle:
        json.dump(data, handle, separators=(",", ":"))
    os.replace(tmp, path)


def init_app(app):
    global _executor
    if _executor is None:
        _executor = ThreadPoolExecutor(max_workers=max(1, app.config["CONVERSION_WORKERS"]), thread_name_prefix="gis2dxf")


class Job:
    def __init__(self, kind, workspace, dataset_id):
        self.id = uuid.uuid4().hex[:12]
        self.kind = kind
        self.workspace = workspace
        self.generation = workspace.generation
        self.dataset_id = dataset_id
        self.status = "queued"
        self.progress = 0.0
        self.stage = "Queued"
        self.logs = []
        self.created = time.time()
        self.started = None
        self.finished = None
        self.error = None
        self.lock = threading.Lock()

    # ----------------------------------------------------------
    @property
    def cancelled(self):
        return self.workspace.generation != self.generation

    def log(self, message, level="info"):
        with self.lock:
            for line in str(message).splitlines() or [""]:
                self.logs.append({"t": time.time(), "level": level, "msg": line})

    def set(self, progress=None, stage=None):
        with self.lock:
            if progress is not None:
                self.progress = max(self.progress, min(100.0, float(progress)))
            if stage is not None:
                self.stage = stage

    def to_dict(self, since=0):
        with self.lock:
            return {
                "id": self.id,
                "kind": self.kind,
                "dataset_id": self.dataset_id,
                "status": self.status,
                "progress": round(self.progress, 1),
                "stage": self.stage,
                "error": self.error,
                "started": self.started,
                "finished": self.finished,
                "elapsed": round((self.finished or time.time()) - (self.started or self.created), 2),
                "log_total": len(self.logs),
                "logs": self.logs[since:],
            }


def get_job(job_id):
    with _jobs_lock:
        return _jobs.get(job_id)


def _register(job):
    with _jobs_lock:
        _jobs[job.id] = job
        while len(_jobs) > _MAX_JOBS:
            _jobs.popitem(last=False)


def _store_log(job):
    """Keep the last log on the dataset so it survives page reloads."""
    with job.lock:
        lines = list(job.logs[-2000:])
    job.workspace.update(job.dataset_id, log=lines)


# ------------------------------------------------------------------
# progress from converter log messages
# ------------------------------------------------------------------

_FEATURES_RE = re.compile(r"^(?P<layer>.*): (?P<count>\d+) features converted(?P<more>\.\.\.)?\.?$")


class ProgressLog:
    """Callable passed to convert_gis_to_dxf(log=...)."""

    STAGES = [
        ("Reading GIS data", 4, "Reading GIS data"),
        ("Reading Shapefile", 7, "Reading GIS data"),
        ("Reading GeoPackage", 7, "Reading GIS data"),
        ("Reading GeoJSON", 7, "Reading GIS data"),
        ("Reading layer", 8, "Reading GIS data"),
        ("Layers found", 11, "Reading GIS data"),
        ("Checking CRS", 13, "Checking CRS"),
        ("CRS transformation", 17, "Checking CRS"),
        ("Creating DXF", 19, "Creating DXF document"),
        ("Saving DXF", 88, "Writing DXF file"),
        ("Conversion completed successfully", 92, "DXF written"),
    ]

    def __init__(self, job, total_features):
        self.job = job
        self.total = max(1, int(total_features or 1))
        self.done_layers = 0
        self.current_layer = None

    def __call__(self, message):
        if self.job.cancelled:
            raise RuntimeError("Workspace was reset - conversion cancelled.")
        text = str(message)
        level = "warn" if (" is empty" in text or "WARNING" in text.upper()) else "info"
        if text.startswith("Output: ") or "completed successfully" in text:
            level = "success"
        self.job.log(text, level)

        for prefix, pct, stage in self.STAGES:
            if text.startswith(prefix):
                self.job.set(pct, stage)
                return
        if text.startswith("Processing layer: "):
            self.current_layer = text[len("Processing layer: "):]
            self.job.set(None, f"Converting layer {self.current_layer}")
            return
        match = _FEATURES_RE.match(text)
        if match:
            count = int(match.group("count"))
            if match.group("more"):
                self.job.set(20 + 66 * (self.done_layers + count) / self.total)
            else:
                self.done_layers += count
                self.job.set(20 + 66 * self.done_layers / self.total)


# ------------------------------------------------------------------
# inspection
# ------------------------------------------------------------------

def submit_inspection(workspace, dataset_id):
    job = Job("inspect", workspace, dataset_id)
    _register(job)
    workspace.update(dataset_id, status="inspecting", message="Inspecting...", job_id=job.id)
    _executor.submit(_run_inspection, job)
    return job


def _run_inspection(job):
    workspace = job.workspace
    dataset = workspace.get(job.dataset_id)
    if dataset is None or job.cancelled:
        return
    job.status, job.started = "running", time.time()
    job.set(5, "Reading GIS file")
    job.log(f"Inspecting {dataset['kind']}: {dataset['main_file']}")
    out_dir = workspace.output_dir(dataset["id"])
    try:
        info, warnings, preview, attributes = inspect_dataset(workspace.main_path(dataset), job.log)
        if job.cancelled:
            return
        job.set(80, "Building input preview")
        os.makedirs(out_dir, exist_ok=True)
        write_json_gz(os.path.join(out_dir, "preview_input.json.gz"), preview)
        with open(os.path.join(out_dir, "attributes_input.json"), "w", encoding="utf-8") as handle:
            json.dump(attributes, handle, separators=(",", ":"))

        for missing in dataset.get("missing", []):
            warnings.insert(0, f"Shapefile part {missing} was not uploaded.")
        for message in warnings:
            job.log(f"WARNING: {message}", "warn")
        crs = info.get("crs") or {}
        job.log(f"Layers: {info['layer_count']}   Features: {info['features']}   Vertices: {info['vertices']}")
        job.log(f"CRS: {('EPSG:' + str(crs['epsg']) + ' - ') if crs.get('epsg') else ''}{crs.get('name', 'not defined')}")
        job.log("Input information detected.", "success")
        job.status, job.finished = "done", time.time()
        job.set(100, "Ready")
        no_crs = any(l["crs"] is None for l in info["layers"])
        workspace.update(
            dataset["id"],
            status="ready",
            message="Ready to convert" + (" - no CRS, conversion will fail" if no_crs else ""),
            info=info,
            warnings=warnings,
        )
    except Exception as error:  # noqa: BLE001 - every failure is reported to the UI
        if job.cancelled:
            return
        job.error = str(error)
        job.status, job.finished = "error", time.time()
        job.log(f"ERROR: {error}", "error")
        job.log(traceback.format_exc(), "debug")
        message = str(error).split("\n")[0]
        if dataset.get("missing"):
            message += f" (missing: {', '.join(dataset['missing'])})"
        workspace.update(dataset["id"], status="invalid", message=message, info=None, warnings=[])
    finally:
        if not job.cancelled:
            _store_log(job)


# ------------------------------------------------------------------
# conversion
# ------------------------------------------------------------------

def output_filename(dataset, requested):
    name = (requested or "").strip()
    if not name:
        name = dataset["name"] + "_Output.dxf"   # same default as Tool/main.py
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .") or "Output"
    if not name.lower().endswith(".dxf"):
        name += ".dxf"
    return name[:180]


def submit_conversion(workspace, dataset_id, params):
    job = Job("convert", workspace, dataset_id)
    _register(job)
    workspace.update(dataset_id, status="queued", message="Queued for conversion...", job_id=job.id, settings=params)
    _executor.submit(_run_conversion, job, params)
    return job


def _run_conversion(job, params):
    workspace = job.workspace
    dataset = workspace.get(job.dataset_id)
    if dataset is None or job.cancelled:
        return
    job.status, job.started = "running", time.time()
    workspace.update(dataset["id"], status="converting", message="Converting...")
    out_dir = workspace.output_dir(dataset["id"])
    os.makedirs(out_dir, exist_ok=True)
    for entry in os.listdir(out_dir):
        if entry.lower().endswith(".dxf") or entry.startswith("preview_output"):
            os.remove(os.path.join(out_dir, entry))
    output_path = os.path.join(out_dir, params["output_name"])

    job.log("========================================")
    job.log("GIS TO DXF CONVERSION")
    job.log("========================================")
    job.log(f"Input:  {dataset['main_file']}")
    job.log(f"Output: {params['output_name']}")
    job.log(
        f"Settings: DXF {params['dxf_version']} | elevation "
        + (f"from field '{params['elevation_field']}'" if params["use_elevation"] and params["elevation_field"] else "disabled (0.0)")
    )
    job.set(2, "Starting")
    tracker = ProgressLog(job, (dataset.get("info") or {}).get("features"))
    started = time.time()
    try:
        convert_gis_to_dxf(
            input_file=workspace.main_path(dataset),
            output_file=output_path,
            elevation_field=params["elevation_field"],
            use_elevation=params["use_elevation"],
            dxf_version=params["dxf_version"],
            log=tracker,
        )
        convert_seconds = time.time() - started
        if job.cancelled:
            return
        job.set(94, "Reading DXF back for preview")
        job.log("Reading the generated DXF back for preview...")
        preview = build_dxf_preview(output_path)
        write_json_gz(os.path.join(out_dir, "preview_output.json.gz"), preview)
        stats = preview["stats"]
        job.log(
            f"DXF check: {stats['entities']} entities on {stats['layers']} layer(s), "
            f"{stats['with_xdata']} with {XDATA_APP_NAME} XDATA, {stats['vertices']} vertices"
        )
        expected = (dataset.get("info") or {}).get("features")
        if expected is not None and stats["with_xdata"] < expected - sum(
            l.get("empty_geometries", 0) for l in dataset["info"]["layers"]
        ):
            job.log("WARNING: fewer DXF entities carry attributes than there are input features.", "warn")
        job.log(f"Finished in {time.time() - started:.2f} s (conversion {convert_seconds:.2f} s).", "success")
        job.status, job.finished = "done", time.time()
        job.set(100, "Completed")
        workspace.update(
            dataset["id"],
            status="converted",
            message="DXF ready",
            output={
                "filename": params["output_name"],
                "size": os.path.getsize(output_path),
                "dxf_version": params["dxf_version"],
                "created": time.time(),
                "seconds": round(time.time() - started, 2),
                "stats": stats,
            },
        )
    except Exception as error:  # noqa: BLE001
        if job.cancelled:
            return
        job.error = str(error)
        job.status, job.finished = "error", time.time()
        job.log("", "error")
        job.log("ERROR:", "error")
        job.log(str(error), "error")
        job.log(traceback.format_exc(), "debug")
        if os.path.exists(output_path):
            try:
                os.remove(output_path)
            except OSError:
                pass
        workspace.update(dataset["id"], status="failed", message=str(error).split("\n")[0], output=None)
    finally:
        if not job.cancelled:
            _store_log(job)


def clear_outputs(workspace, dataset_id):
    shutil.rmtree(workspace.output_dir(dataset_id), ignore_errors=True)
