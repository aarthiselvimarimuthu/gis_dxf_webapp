"""
Read an uploaded dataset with the converter's own read_gis_file() and collect
everything the UI shows before conversion: layers, CRS, feature counts,
geometry types, fields, bounds, warnings and the input drawing preview.
"""

import datetime
import math
import numbers

from ..conversion import check_layer_crs_consistency, read_gis_file
from .preview import build_gis_preview

ELEVATION_CANDIDATES = ("elevation", "elev", "ele", "z", "height", "contour", "level", "rl")


def json_value(value):
    """Make attribute values safe for JSON (numpy scalars, NaN, dates, bytes)."""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, numbers.Integral):
        return int(value)
    if isinstance(value, numbers.Real):
        value = float(value)
        return value if math.isfinite(value) else None
    if isinstance(value, (datetime.date, datetime.datetime, datetime.time)):
        return value.isoformat()
    if isinstance(value, bytes):
        return f"<{len(value)} bytes>"
    try:
        import pandas as pd

        if value is pd.NaT or (not isinstance(value, str) and pd.isna(value)):
            return None
        if isinstance(value, pd.Timestamp):
            return value.isoformat()
    except (ImportError, TypeError, ValueError):
        pass
    return str(value)


def _crs_info(crs):
    if crs is None:
        return None
    from pyproj import CRS

    crs = CRS.from_user_input(crs)
    info = {"name": crs.name, "epsg": crs.to_epsg(), "geographic": bool(getattr(crs, "is_geographic", False)), "units": None}
    try:
        axes = crs.axis_info
        if axes:
            info["units"] = axes[0].unit_name
    except Exception:
        pass
    try:
        info["wkt"] = crs.to_wkt()
    except Exception:
        info["wkt"] = str(crs)
    return info


def suggest_elevation_field(fields):
    names = [f["name"] for f in fields]
    if "Elevation" in names:
        return "Elevation"
    lowered = {n.lower(): n for n in names}
    for candidate in ELEVATION_CANDIDATES:
        if candidate in lowered:
            return lowered[candidate]
    return None


def inspect_dataset(path, log):
    layers = read_gis_file(path, log)
    if not layers:
        raise ValueError("No layers found in the file.")

    warnings = []
    layer_infos = []
    attributes = []

    for layer_name, gdf in layers:
        try:
            geom_col = gdf.geometry.name
        except Exception:
            geom_col = "geometry"
        fields = []
        for column in gdf.columns:
            if str(column) in (geom_col, "geometry"):
                continue
            try:
                dtype = str(gdf[column].dtype)
            except Exception:
                dtype = "object"
            fields.append({"name": str(column), "dtype": dtype})

        geometry_types = {}
        empty = 0
        for geometry in gdf.geometry:
            if geometry is None or geometry.is_empty:
                empty += 1
                continue
            geometry_types[geometry.geom_type] = geometry_types.get(geometry.geom_type, 0) + 1

        crs = _crs_info(gdf.crs)
        if crs is None:
            warnings.append(f"Layer '{layer_name}' has no CRS (missing .prj?). The converter stops on layers without CRS.")
        elif crs["geographic"]:
            warnings.append(
                f"Layer '{layer_name}' uses a geographic CRS ({crs['name']}). Coordinates are kept as degrees - "
                "the converter does not reproject."
            )
        if empty:
            warnings.append(f"Layer '{layer_name}': {empty} feature(s) without geometry will be skipped.")
        if len(gdf) == 0:
            warnings.append(f"Layer '{layer_name}' is empty.")

        layer_infos.append({
            "name": layer_name,
            "features": int(len(gdf)),
            "empty_geometries": empty,
            "geometry_types": geometry_types,
            "fields": fields,
            "crs": crs,
        })

        field_names = [f["name"] for f in fields]
        rows = []
        for _index, row in gdf.iterrows():
            rows.append([json_value(row[name]) for name in field_names])
        attributes.append({"name": layer_name, "fields": field_names, "rows": rows})

    if all(info["crs"] is not None for info in layer_infos):   # missing CRS is reported above
        try:
            check_layer_crs_consistency(layers)
        except ValueError as error:
            warnings.append(str(error).split("\n")[0] + " The converter will refuse this file.")

    preview = build_gis_preview(layers)

    all_fields = []
    seen = set()
    for layer in layer_infos:
        for field in layer["fields"]:
            if field["name"] not in seen:
                seen.add(field["name"])
                all_fields.append(field)

    first_crs = next((l["crs"] for l in layer_infos if l["crs"]), None)
    info = {
        "layers": layer_infos,
        "layer_count": len(layer_infos),
        "features": sum(l["features"] for l in layer_infos),
        "fields": all_fields,
        "elevation_field": suggest_elevation_field(all_fields),
        "crs": {k: v for k, v in (first_crs or {}).items() if k != "wkt"} or None,
        "crs_wkt": (first_crs or {}).get("wkt"),
        "bounds": preview["bounds"],
        "vertices": preview["stats"]["vertices"],
    }
    return info, warnings, preview, attributes
