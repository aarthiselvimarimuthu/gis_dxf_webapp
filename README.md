# GIS2DXF Workspace

A Flask web app around your existing **GIS TO DXF CONVERTER ENGINE**
(`Tool/converter.py`). Upload GIS data, convert it to DXF with your own code,
compare the input and the DXF side by side, inspect attributes and download the
result. It runs in a black, charcoal and neon-green CAD-style workspace.

![Split compare: GIS input and generated DXF with a selected entity](docs/split-compare.png)

| Input view | Contours, input vs DXF |
|---|---|
| ![Input view](docs/input-view.png) | ![Contours split view](docs/contours-split.png) |

**Features:** drag-and-drop upload (shapefile sets, ZIP, GeoPackage, GeoJSON) ·
live conversion progress and log · input and DXF preview with zoom, pan, window
zoom and layer visibility · click an entity to see its XDATA and source
attributes · DXF download · one-click workspace reset.

`webapp/conversion/converter.py` is your `Tool/converter.py`, copied
**byte-for-byte**. The web layer only calls `read_gis_file()`,
`check_layer_crs_consistency()` and `convert_gis_to_dxf()`.

---

## Quick start (Windows)

1. Clone or download the repository, for example into `D:\Aarthi\gis_dxf_webapp`:
   `git clone https://github.com/<your-user>/gis_dxf_webapp.git`
2. Double-click **`start_windows.bat`**.
   On the first run it creates `.venv` and installs `requirements.txt`. Then it
   opens <http://127.0.0.1:5000>.

You can also reuse your existing `Tool\.venv`, which already has geopandas, ezdxf,
pyproj, shapely and pyogrio:

```bat
D:\Aarthi\Traning\Python\gis_to_dxf\Tool\.venv\Scripts\activate
pip install flask
cd D:\Aarthi\gis_dxf_webapp
python run.py
```

Options: `python run.py --port 8080`, `--host 0.0.0.0` (allow other PCs on the LAN),
`--no-browser`, `--debug`.

macOS / Linux: `./start.sh`

---

## Using the workspace

| Area | What it does |
|---|---|
| **Project Browser** (left) | Drag and drop files or whole folders, or click *Browse files*. A shapefile is grouped with its `.shx .dbf .prj .cpg …`. Missing parts show in red. If you drop a forgotten `.prj` later, it attaches to the same shapefile and the shapefile is read again. ZIP, GeoPackage (all layers) and GeoJSON also work. Each dataset card shows its type, size, files, feature count and live status. |
| **Conversion Settings** | Elevation field (any attribute field), elevation on/off, DXF version (R2000–R2018), output file name. The CRS is shown but never changed. |
| **Ribbon** | Upload · Re-inspect · Remove · **Convert** · Convert all · Save log · **Download DXF** · Zoom in/out/extents/window · Pan · Select · Input/DXF/Split view · Grid · Fill · Layer tint · Layers · **Reset**. |
| **Drawing area** | *Input · GIS* draws the source geometry. *Output · DXF* draws the generated DXF, **read back from the file with ezdxf**, so it matches what AutoCAD opens. *Split* shows both with synced cameras. Wheel = zoom at the cursor, drag = pan, double middle-click = extents, click = select. |
| **Properties** (right) | File, layers, geometry types, fields, CRS, extents and DXF statistics (entities, types, XDATA count, elevation range). Selecting an object shows its DXF entity properties, its `GIS_ATTRIBUTES` XDATA, and the GIS attributes of the matching source feature. |
| **Layers** (right) | Eye toggle, colour, entity count. Click a name to zoom to that layer, double-click to isolate it, or use All on / All off / Invert. |
| **Command line** (bottom) | Live conversion log with Info/Warnings/Errors filters, copy, download and clear. It also accepts AutoCAD-style commands: `HELP`, `CONVERT`, `ZE`, `ZOOM W`, `LAYOFF *`, `LAYISO name`, `ELEV Elevation`, `DXFVER R2013`, `USE 2`… Typing anywhere goes to the command line. |
| **Status bar** | Live X/Y coordinates, GRID / FILL / LAYER TINT toggles, messages, selection, entity count, zoom %, CRS. |

Shortcuts: `1` `2` `3` switch views · `+` `−` zoom · `F7` grid · `F1` help ·
`Ctrl+O` upload · `Ctrl+Enter` convert · `Ctrl+S` download · `Ctrl+9` command line ·
`Esc` clears the selection or mode.

**Reset** deletes every uploaded file and generated DXF on the server, then clears the drawing, log and settings.

---

## Project layout

```
gis_dxf_webapp/
├── run.py                      start the server
├── config.py                   upload limits, DXF versions, worker count (env overridable)
├── requirements.txt
├── start_windows.bat / start.sh
└── webapp/
    ├── __init__.py             Flask app factory
    ├── conversion/
    │   ├── converter.py        ← YOUR converter, unchanged
    │   └── __init__.py         exposes the functions the app uses
    ├── services/
    │   ├── workspace.py        per-browser workspace folders, upload grouping, ZIP unpacking
    │   ├── inspector.py        reads input with read_gis_file(): layers, CRS, fields, warnings
    │   ├── jobs.py             background inspect/convert jobs, progress from converter log lines
    │   └── preview.py          drawing JSON for input (GIS) and output (DXF read back via ezdxf)
    ├── routes/
    │   ├── pages.py            GET /
    │   └── api.py              JSON API (see docstring for every endpoint)
    ├── templates/index.html    workspace layout
    └── static/
        ├── css/workspace.css   theme
        └── js/viewer.js        canvas CAD viewer (zoom, pan, window, pick, layers, grid)
            js/app.js           UI controller, uploads, jobs, commands
```

Uploaded data and results go in `instance/workspaces/<id>/`. Each browser gets
its own workspace, and it survives page reloads and server restarts. Workspaces
untouched for 72 hours are deleted when the server starts (`WORKSPACE_TTL_HOURS`).

### Updating the converter

Replace `webapp/conversion/converter.py` with your new version and restart. The app
expects the same function names and signature
(`convert_gis_to_dxf(input_file, output_file, elevation_field, use_elevation, dxf_version, log)`).
Progress is read from the converter's own log messages ("Reading GIS data...",
"<layer>: N features converted...", "Saving DXF..."). If you rename those messages,
the progress bar becomes coarser, but conversion still works.

### Configuration (environment variables)

| Variable | Default | |
|---|---|---|
| `MAX_UPLOAD_MB` | 1024 | per upload request |
| `CONVERSION_WORKERS` | 2 | parallel conversions |
| `WORKSPACE_ROOT` | `instance/workspaces` | |
| `WORKSPACE_TTL_HOURS` | 72 | |
| `SECRET_KEY` | generated into `instance/secret.key` | |

`python run.py` uses Flask's built-in server, which is fine on one PC or a small
team LAN. For a shared server, run it with a WSGI server, for example
`pip install waitress` then `waitress-serve --threads 8 run:app`.
