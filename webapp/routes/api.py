"""
JSON API used by the workspace UI.

GET    /api/health                              engine + library versions
GET    /api/workspace                           datasets in this browser's workspace
DELETE /api/workspace                           reset: delete every file, start fresh
POST   /api/upload                              multipart "files" (SHP set, ZIP, GPKG, GeoJSON)
DELETE /api/datasets/<id>                       remove one dataset
POST   /api/datasets/<id>/inspect               re-read the input
POST   /api/datasets/<id>/convert               start conversion  -> job
GET    /api/jobs/<job_id>?since=N               job status + new log lines
GET    /api/datasets/<id>/log                   last log of the dataset (?format=txt to download)
GET    /api/datasets/<id>/preview/input         input drawing (GIS geometry)
GET    /api/datasets/<id>/preview/output        output drawing (read back from the DXF)
GET    /api/datasets/<id>/feature/<layer>/<n>   attributes of one input feature
GET    /api/datasets/<id>/entity/<handle>       properties + XDATA of one DXF entity
GET    /api/datasets/<id>/download              the DXF file
"""

import datetime
import gzip
import json
import os
from importlib import metadata

from flask import Blueprint, Response, abort, current_app, jsonify, request, send_file

from ..conversion import XDATA_APP_NAME
from ..services import jobs, workspace as ws_service
from ..services.preview import dxf_entity_info

api_bp = Blueprint("api", __name__)

_ACTIVE = ("inspecting", "queued", "converting")


def _workspace():
    return ws_service.current_workspace()


def _dataset_or_404(workspace, dataset_id):
    dataset = workspace.get(dataset_id)
    if dataset is None:
        abort(404, description="Dataset not found in this workspace.")
    return dataset


def _workspace_payload(workspace):
    return {"ok": True, "workspace": workspace.id, "datasets": workspace.list()}


# ------------------------------------------------------------------

@api_bp.get("/health")
def health():
    versions = {}
    for package in ("flask", "geopandas", "ezdxf", "pyproj", "shapely", "pyogrio", "pandas"):
        try:
            versions[package] = metadata.version(package)
        except metadata.PackageNotFoundError:
            try:
                versions[package] = getattr(__import__(package), "__version__", "installed")
            except ImportError:
                versions[package] = None
    return jsonify(ok=True, versions=versions, xdata_app=XDATA_APP_NAME, dxf_versions=current_app.config["DXF_VERSIONS"])


@api_bp.get("/workspace")
def get_workspace():
    return jsonify(_workspace_payload(_workspace()))


@api_bp.delete("/workspace")
def reset_workspace():
    fresh = ws_service.reset_workspace(_workspace())
    return jsonify(_workspace_payload(fresh))


@api_bp.post("/upload")
def upload():
    workspace = _workspace()
    files = request.files.getlist("files")
    if not files:
        abort(400, description="No files received.")
    new_ids, updated_ids, ignored = ws_service.ingest_upload(workspace, files)
    for dataset_id in new_ids + updated_ids:
        jobs.clear_outputs(workspace, dataset_id)
        jobs.submit_inspection(workspace, dataset_id)
    payload = _workspace_payload(workspace)
    payload.update(new=new_ids, updated=updated_ids, ignored=ignored)
    return jsonify(payload)


@api_bp.delete("/datasets/<dataset_id>")
def delete_dataset(dataset_id):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    workspace.remove(dataset_id)
    return jsonify(_workspace_payload(workspace))


@api_bp.post("/datasets/<dataset_id>/inspect")
def reinspect(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    if dataset["status"] in _ACTIVE:
        abort(409, description="This dataset is busy.")
    jobs.clear_outputs(workspace, dataset_id)
    workspace.update(dataset_id, output=None)
    job = jobs.submit_inspection(workspace, dataset_id)
    return jsonify(ok=True, job=job.to_dict())


@api_bp.post("/datasets/<dataset_id>/convert")
def convert(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    if dataset["status"] in _ACTIVE:
        abort(409, description="This dataset is already being processed.")
    if not dataset.get("info"):
        abort(400, description="The input could not be read - fix the upload first.")

    body = request.get_json(silent=True) or {}
    versions = current_app.config["DXF_VERSIONS"]
    dxf_version = body.get("dxf_version") or current_app.config["DEFAULT_DXF_VERSION"]
    if dxf_version not in versions:
        abort(400, description=f"Unsupported DXF version {dxf_version}. Choose one of: {', '.join(versions)}")
    params = {
        "elevation_field": (body.get("elevation_field") or "").strip() or current_app.config["DEFAULT_ELEVATION_FIELD"],
        "use_elevation": bool(body.get("use_elevation", True)),
        "dxf_version": dxf_version,
        "output_name": jobs.output_filename(dataset, body.get("output_name")),
    }
    job = jobs.submit_conversion(workspace, dataset_id, params)
    return jsonify(ok=True, job=job.to_dict())


@api_bp.get("/jobs/<job_id>")
def job_status(job_id):
    job = jobs.get_job(job_id)
    if job is None or job.workspace.id != _workspace().id:
        abort(404, description="Job not found.")
    since = max(0, request.args.get("since", 0, type=int))
    dataset = job.workspace.get(job.dataset_id)
    return jsonify(ok=True, job=job.to_dict(since), dataset=ws_service.public_dataset(dataset) if dataset else None)


@api_bp.get("/datasets/<dataset_id>/log")
def dataset_log(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    lines = dataset.get("log") or []
    if request.args.get("format") == "txt":
        text = "\n".join(
            f"[{datetime.datetime.fromtimestamp(l['t']).strftime('%Y-%m-%d %H:%M:%S')}] {l['level'].upper():7} {l['msg']}"
            for l in lines
        )
        return Response(
            text + "\n",
            mimetype="text/plain",
            headers={"Content-Disposition": f'attachment; filename="{dataset["name"]}_conversion_log.txt"'},
        )
    return jsonify(ok=True, logs=lines)


def _send_json_file(path):
    """Serve a gzip-stored preview; browsers decompress it transparently."""
    gz_path = path + ".gz"
    if not os.path.exists(gz_path):
        abort(404, description="Preview not available yet.")
    if "gzip" in request.headers.get("Accept-Encoding", ""):
        response = send_file(gz_path, mimetype="application/json", max_age=0)
        response.headers["Content-Encoding"] = "gzip"
        response.headers["Vary"] = "Accept-Encoding"
        return response
    with gzip.open(gz_path, "rb") as handle:
        return Response(handle.read(), mimetype="application/json")


@api_bp.get("/datasets/<dataset_id>/preview/input")
def preview_input(dataset_id):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    return _send_json_file(os.path.join(workspace.output_dir(dataset_id), "preview_input.json"))


@api_bp.get("/datasets/<dataset_id>/preview/output")
def preview_output(dataset_id):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    return _send_json_file(os.path.join(workspace.output_dir(dataset_id), "preview_output.json"))


_attribute_cache = {}


@api_bp.get("/datasets/<dataset_id>/feature/<int:layer_index>/<int:feature_index>")
def feature(dataset_id, layer_index, feature_index):
    workspace = _workspace()
    _dataset_or_404(workspace, dataset_id)
    path = os.path.join(workspace.output_dir(dataset_id), "attributes_input.json")
    if not os.path.exists(path):
        abort(404, description="Attributes not available.")
    key = (path, os.path.getmtime(path))
    layers = _attribute_cache.get(key)
    if layers is None:
        with open(path, encoding="utf-8") as handle:
            layers = json.load(handle)
        _attribute_cache.clear()
        _attribute_cache[key] = layers
    if not (0 <= layer_index < len(layers)) or not (0 <= feature_index < len(layers[layer_index]["rows"])):
        abort(404, description="Feature not found.")
    layer = layers[layer_index]
    row = layer["rows"][feature_index]
    return jsonify(
        ok=True,
        layer=layer["name"],
        index=feature_index,
        attributes=[{"field": f, "value": v} for f, v in zip(layer["fields"], row)],
    )


@api_bp.get("/datasets/<dataset_id>/entity/<handle>")
def entity(dataset_id, handle):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    output = dataset.get("output")
    if not output:
        abort(404, description="No DXF output yet.")
    path = os.path.join(workspace.output_dir(dataset_id), output["filename"])
    if not os.path.exists(path):
        abort(404, description="DXF file missing.")
    field_order = [f["name"] for f in ((dataset.get("info") or {}).get("fields") or [])]
    info = dxf_entity_info(path, handle, XDATA_APP_NAME, field_order)
    if info is None:
        abort(404, description=f"No entity with handle {handle}.")
    return jsonify(ok=True, handle=handle, **info)


@api_bp.get("/datasets/<dataset_id>/download")
def download(dataset_id):
    workspace = _workspace()
    dataset = _dataset_or_404(workspace, dataset_id)
    output = dataset.get("output")
    if not output:
        abort(404, description="Convert the dataset first.")
    path = os.path.join(workspace.output_dir(dataset_id), output["filename"])
    if not os.path.exists(path):
        abort(404, description="DXF file missing - convert again.")
    return send_file(path, mimetype="application/dxf", as_attachment=True, download_name=output["filename"], max_age=0)
