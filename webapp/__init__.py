"""
Flask application factory for the GIS to DXF web workspace.
"""

import os
import logging

from flask import Flask, jsonify
from werkzeug.exceptions import HTTPException, RequestEntityTooLarge

from config import Config


def create_app(config_object=Config):
    app = Flask(__name__)
    app.config.from_object(config_object)

    os.makedirs(app.config["WORKSPACE_ROOT"], exist_ok=True)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("ezdxf").setLevel(logging.WARNING)  # ezdxf is chatty at INFO

    from .services import workspace, jobs

    workspace.init_app(app)
    jobs.init_app(app)

    from .routes.pages import pages_bp
    from .routes.api import api_bp

    app.register_blueprint(pages_bp)
    app.register_blueprint(api_bp, url_prefix="/api")

    @app.errorhandler(RequestEntityTooLarge)
    def too_large(_error):
        limit_mb = app.config["MAX_CONTENT_LENGTH"] // (1024 * 1024)
        return jsonify(ok=False, error=f"Upload exceeds the {limit_mb} MB limit."), 413

    @app.errorhandler(HTTPException)
    def http_error(error):
        from flask import request

        if request.path.startswith("/api/"):
            return jsonify(ok=False, error=error.description), error.code
        return error

    return app
