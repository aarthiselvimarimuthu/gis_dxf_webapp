"""HTML page: the single-page CAD workspace."""

from flask import Blueprint, current_app, render_template

from ..services.workspace import current_workspace

pages_bp = Blueprint("pages", __name__)


@pages_bp.get("/")
def index():
    current_workspace()  # make sure the browser has a workspace id
    return render_template(
        "index.html",
        dxf_versions=current_app.config["DXF_VERSIONS"],
        default_dxf_version=current_app.config["DEFAULT_DXF_VERSION"],
        default_elevation_field=current_app.config["DEFAULT_ELEVATION_FIELD"],
        max_upload_mb=current_app.config["MAX_CONTENT_LENGTH"] // (1024 * 1024),
    )
