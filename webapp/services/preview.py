"""
Drawing previews for the browser canvas.

* build_gis_preview(layers)  - geometry of the *input* GIS layers (from read_gis_file)
* build_dxf_preview(path)    - geometry read back from the *generated DXF* with ezdxf,
                               so the Output view shows exactly what is in the file.
* dxf_entity_info(...)       - properties + XDATA attributes of one DXF entity.

Preview JSON layout (coordinates are relative to "origin" to keep them short and
precise even for large projected coordinates):

    {
      "origin": [ox, oy], "bounds": [minx, miny, maxx, maxy],
      "layers": [
         {"name": ..., "color": "#rrggbb" | null, "entities": n,
          "paths":  [{"r": ref, "c": 0|1, "p": [x0, y0, x1, y1, ...]}, ...],
          "points": [{"r": ref, "p": [x, y]}, ...],
          "texts":  [{"r": ref, "p": [x, y], "t": "...", "h": height, "a": degrees}, ...]}
      ],
      "stats": {...}
    }
"""

import math
import os
import threading
from collections import Counter, OrderedDict

# ------------------------------------------------------------------
# generic builder
# ------------------------------------------------------------------


class PreviewBuilder:
    def __init__(self):
        self.layers = OrderedDict()
        self.minx = self.miny = math.inf
        self.maxx = self.maxy = -math.inf
        self.vertices = 0

    def layer(self, name, color=None, meta=None):
        if name not in self.layers:
            self.layers[name] = {
                "name": name, "color": color, "meta": meta or {},
                "paths": [], "points": [], "texts": [], "entities": 0,
            }
        return self.layers[name]

    def _grow(self, x, y):
        if x < self.minx: self.minx = x
        if x > self.maxx: self.maxx = x
        if y < self.miny: self.miny = y
        if y > self.maxy: self.maxy = y

    def add_path(self, layer, coords, closed, ref, color=None):
        flat = []
        for c in coords:
            x, y = float(c[0]), float(c[1])
            if not (math.isfinite(x) and math.isfinite(y)):
                continue
            flat.append(x); flat.append(y)
            self._grow(x, y)
        if len(flat) < 4:
            if len(flat) == 2:
                self.add_point(layer, flat[0], flat[1], ref, color)
            return
        item = {"r": ref, "c": 1 if closed else 0, "p": flat}
        if color:
            item["k"] = color
        self.layer(layer)["paths"].append(item)
        self.vertices += len(flat) // 2

    def add_point(self, layer, x, y, ref, color=None):
        x, y = float(x), float(y)
        if not (math.isfinite(x) and math.isfinite(y)):
            return
        self._grow(x, y)
        item = {"r": ref, "p": [x, y]}
        if color:
            item["k"] = color
        self.layer(layer)["points"].append(item)
        self.vertices += 1

    def add_text(self, layer, x, y, text, height, rotation, ref, color=None):
        x, y = float(x), float(y)
        if not (math.isfinite(x) and math.isfinite(y)):
            return
        self._grow(x, y)
        item = {"r": ref, "p": [x, y], "t": str(text)[:200], "h": float(height or 1.0), "a": float(rotation or 0.0)}
        if color:
            item["k"] = color
        self.layer(layer)["texts"].append(item)

    def finish(self, stats=None):
        if not math.isfinite(self.minx):
            bounds = [0.0, 0.0, 0.0, 0.0]
        else:
            bounds = [self.minx, self.miny, self.maxx, self.maxy]
        ox, oy = bounds[0], bounds[1]
        extent = max(bounds[2] - bounds[0], bounds[3] - bounds[1], 1e-12)
        # Keep ~1e-7 of the drawing extent: sub-millimetre for projected data,
        # ~1 cm for geographic degrees - far below one screen pixel.
        decimals = max(0, min(12, int(math.ceil(-math.log10(extent * 1e-7)))))

        def rel(flat):
            return [round(v - (ox if i % 2 == 0 else oy), decimals) for i, v in enumerate(flat)]

        layers = []
        for data in self.layers.values():
            for item in data["paths"]:
                item["p"] = rel(item["p"])
            for item in data["points"]:
                item["p"] = rel(item["p"])
            for item in data["texts"]:
                item["p"] = rel(item["p"])
            layers.append(data)
        return {
            "origin": [ox, oy],
            "bounds": bounds,
            "decimals": decimals,
            "layers": layers,
            "stats": dict(stats or {}, vertices=self.vertices),
        }


# ------------------------------------------------------------------
# GIS input preview
# ------------------------------------------------------------------


def _walk_geometry(builder, layer, geometry, ref):
    """Mirror of converter.convert_geometry: same parts, same rings."""
    if geometry is None or geometry.is_empty:
        return
    kind = geometry.geom_type
    if kind == "Point":
        builder.add_point(layer, geometry.x, geometry.y, ref)
    elif kind in ("LineString", "LinearRing"):
        builder.add_path(layer, geometry.coords, kind == "LinearRing", ref)
    elif kind == "Polygon":
        builder.add_path(layer, geometry.exterior.coords, True, ref)
        for ring in geometry.interiors:
            builder.add_path(layer, ring.coords, True, ref)
    elif kind in ("MultiPoint", "MultiLineString", "MultiPolygon", "GeometryCollection"):
        for part in geometry.geoms:
            _walk_geometry(builder, layer, part, ref)


def build_gis_preview(layers):
    builder = PreviewBuilder()
    feature_total = 0
    for layer_name, gdf in layers:
        entry = builder.layer(layer_name)
        for position, geometry in enumerate(gdf.geometry):
            if geometry is None or geometry.is_empty:
                continue
            _walk_geometry(builder, layer_name, geometry, position)
            entry["entities"] += 1
            feature_total += 1
    return builder.finish({"features": feature_total, "layers": len(builder.layers)})


# ------------------------------------------------------------------
# DXF output preview
# ------------------------------------------------------------------

def _rgb_hex(rgb):
    return "#{:02x}{:02x}{:02x}".format(*[int(v) for v in rgb])


def _layer_colors(doc):
    from ezdxf import colors

    result = {}
    for layer in doc.layers:
        name = layer.dxf.name
        try:
            rgb = layer.rgb
        except Exception:
            rgb = None
        aci = abs(layer.dxf.get("color", 7)) or 7
        if rgb is None:
            rgb = colors.aci2rgb(aci)
        result[name.lower()] = {
            "name": name,
            "aci": aci,
            "color": _rgb_hex(rgb),
            "on": layer.is_on(),
            "frozen": layer.is_frozen(),
            "locked": layer.is_locked(),
            "linetype": layer.dxf.get("linetype", "Continuous"),
        }
    return result


def _entity_color(entity, layer_info, parent_color=None):
    """Hex colour if it differs from BYLAYER, otherwise None."""
    from ezdxf import colors

    if entity.dxf.hasattr("true_color"):
        return _rgb_hex(colors.int2rgb(entity.dxf.true_color))
    aci = entity.dxf.get("color", 256)
    if aci == 256:
        return None
    if aci == 0:
        return parent_color
    if aci == 7:
        return None if (layer_info and layer_info["aci"] == 7) else "#ffffff"
    return _rgb_hex(colors.aci2rgb(abs(aci)))


class _DxfWalker:
    def __init__(self, doc, builder):
        self.doc = doc
        self.builder = builder
        self.msp = doc.modelspace()
        self.layer_info = _layer_colors(doc)
        self.types = Counter()
        self.unsupported = Counter()
        self.with_xdata = 0
        self.elevations = []
        self._tolerance = None

    @property
    def tolerance(self):
        if self._tolerance is None:
            from ezdxf import bbox

            try:
                box = bbox.extents(self.msp, fast=True)
                size = max(box.size.x, box.size.y) if box.has_data else 1.0
            except Exception:
                size = 1.0
            self._tolerance = max(size / 4000.0, 1e-9)
        return self._tolerance

    def _layer_name(self, entity, inherited):
        name = entity.dxf.get("layer", "0")
        if inherited and name == "0":
            return inherited
        info = self.layer_info.get(name.lower())
        return info["name"] if info else name

    def _ensure_layer(self, name):
        info = self.layer_info.get(name.lower())
        return self.builder.layer(
            name,
            color=info["color"] if info else "#ffffff",
            meta={k: info[k] for k in ("aci", "on", "frozen", "locked", "linetype")} if info else {},
        ), info

    def _path(self, entity):
        from ezdxf import path as ezpath

        return ezpath.make_path(entity)

    def walk(self, entity, inherited_layer=None, ref=None, parent_color=None, depth=0):
        kind = entity.dxftype()
        layer = self._layer_name(entity, inherited_layer)
        entry, info = self._ensure_layer(layer)
        color = _entity_color(entity, info, parent_color)
        handle = ref or entity.dxf.get("handle")
        top_level = depth == 0
        if top_level:
            self.types[kind] += 1
            entry["entities"] += 1
            xdata = getattr(entity, "xdata", None)
            if xdata is not None and len(getattr(xdata, "data", {})):
                self.with_xdata += 1

        try:
            if kind == "POINT":
                loc = entity.dxf.location
                self.builder.add_point(layer, loc.x, loc.y, handle, color)
                if top_level:
                    self.elevations.append(loc.z)
            elif kind == "LWPOLYLINE":
                points = entity.get_points("xyb")
                extrusion = entity.dxf.get("extrusion", (0, 0, 1))
                plain = all(abs(p[2]) < 1e-12 for p in points) and tuple(extrusion) == (0, 0, 1)
                if plain:
                    self.builder.add_path(layer, points, entity.closed, handle, color)
                else:
                    self.builder.add_path(layer, self._path(entity).flattening(self.tolerance), entity.closed, handle, color)
                if top_level:
                    self.elevations.append(entity.dxf.get("elevation", 0.0))
            elif kind == "LINE":
                s, e = entity.dxf.start, entity.dxf.end
                self.builder.add_path(layer, [(s.x, s.y), (e.x, e.y)], False, handle, color)
            elif kind in ("CIRCLE", "ARC", "ELLIPSE", "SPLINE", "HELIX"):
                closed = kind == "CIRCLE" or (kind == "ELLIPSE" and abs(entity.dxf.end_param - entity.dxf.start_param) >= math.tau - 1e-9)
                self.builder.add_path(layer, self._path(entity).flattening(self.tolerance), closed, handle, color)
            elif kind == "POLYLINE":
                if entity.is_2d_polyline or entity.is_3d_polyline:
                    self.builder.add_path(layer, self._path(entity).flattening(self.tolerance), entity.is_closed, handle, color)
                else:
                    for sub in entity.virtual_entities():
                        self.walk(sub, layer, handle, color, depth + 1)
            elif kind in ("SOLID", "TRACE", "3DFACE"):
                pts = [entity.dxf.get(n) for n in ("vtx0", "vtx1", "vtx3", "vtx2") if entity.dxf.hasattr(n)]
                self.builder.add_path(layer, [(p.x, p.y) for p in pts], True, handle, color)
            elif kind == "HATCH" or kind == "MPOLYGON":
                from ezdxf import path as ezpath

                for boundary in ezpath.from_hatch(entity):
                    self.builder.add_path(layer, boundary.flattening(self.tolerance), True, handle, color)
            elif kind == "TEXT" or kind == "ATTRIB":
                ins = entity.dxf.insert
                self.builder.add_text(layer, ins.x, ins.y, entity.dxf.get("text", ""), entity.dxf.get("height", 1.0), entity.dxf.get("rotation", 0.0), handle, color)
            elif kind == "MTEXT":
                ins = entity.dxf.insert
                self.builder.add_text(layer, ins.x, ins.y, entity.plain_text(), entity.dxf.get("char_height", 1.0), entity.dxf.get("rotation", 0.0), handle, color)
            elif kind in ("INSERT", "DIMENSION", "LEADER", "MLINE", "MLEADER", "MULTILEADER", "ACAD_TABLE"):
                if depth < 8:
                    for sub in entity.virtual_entities():
                        self.walk(sub, layer, handle, color, depth + 1)
            else:
                self.unsupported[kind] += 1
        except Exception:
            self.unsupported[kind] += 1


def build_dxf_preview(dxf_path):
    import ezdxf

    doc = ezdxf.readfile(dxf_path)
    builder = PreviewBuilder()
    walker = _DxfWalker(doc, builder)
    for entity in walker.msp:
        walker.walk(entity)

    # Layers that exist in the table but hold no entities are still listed.
    for key, info in walker.layer_info.items():
        if info["name"] not in builder.layers and info["name"] not in ("0", "Defpoints"):
            walker._ensure_layer(info["name"])

    elevations = [z for z in walker.elevations if z is not None and math.isfinite(z)]
    try:
        units = doc.units
    except Exception:
        units = 0
    stats = {
        "dxf_version": doc.dxfversion,
        "acad_release": doc.acad_release,
        "entities": sum(walker.types.values()),
        "types": dict(walker.types.most_common()),
        "unsupported": dict(walker.unsupported),
        "layers": len([l for l in builder.layers.values() if l["entities"]]),
        "layer_table": len(walker.layer_info),
        "with_xdata": walker.with_xdata,
        "xdata_apps": sorted(a.dxf.name for a in doc.appids),
        "elevation_min": min(elevations) if elevations else None,
        "elevation_max": max(elevations) if elevations else None,
        "elevation_levels": len(set(round(z, 6) for z in elevations)),
        "units": units,
        "file_size": os.path.getsize(dxf_path),
    }
    preview = builder.finish(stats)
    preview["layers"] = [l for l in preview["layers"] if l["entities"] or l["paths"] or l["points"]] + [
        l for l in preview["layers"] if not (l["entities"] or l["paths"] or l["points"])
    ]
    return preview


# ------------------------------------------------------------------
# single entity inspection
# ------------------------------------------------------------------

_doc_cache = OrderedDict()
_doc_lock = threading.Lock()


def _cached_doc(dxf_path):
    import ezdxf

    key = (dxf_path, os.path.getmtime(dxf_path))
    with _doc_lock:
        if key in _doc_cache:
            _doc_cache.move_to_end(key)
            return _doc_cache[key]
    doc = ezdxf.readfile(dxf_path)
    with _doc_lock:
        _doc_cache[key] = doc
        while len(_doc_cache) > 3:
            _doc_cache.popitem(last=False)
    return doc


_XDATA_TYPES = {1000: "string", 1040: "real", 1070: "bool/int16", 1071: "int32"}


def parse_xdata(tags, field_order=None):
    """
    Turn the converter's XDATA list [(1000, name), (code, value), ...] back into
    attribute rows. Long strings are written as several 1000 chunks; knowing the
    field order lets us join them again.
    """
    tags = [(int(code), value) for code, value in tags]
    known = set(field_order or [])
    rows = []
    i = 0
    while i < len(tags):
        code, name = tags[i]
        i += 1
        if code != 1000:
            rows.append({"field": f"({code})", "value": name, "type": _XDATA_TYPES.get(code, str(code))})
            continue
        if i >= len(tags):
            rows.append({"field": str(name), "value": None, "type": "-"})
            break
        vcode, value = tags[i]
        i += 1
        # join continuation chunks of long strings
        while (
            vcode == 1000 and known and i < len(tags) and tags[i][0] == 1000
            and str(tags[i][1]) not in known and len(str(value)) % 255 == 0 and value
        ):
            value = str(value) + str(tags[i][1])
            i += 1
        rows.append({"field": str(name), "value": value, "type": _XDATA_TYPES.get(vcode, str(vcode))})
    return rows


def dxf_entity_info(dxf_path, handle, xdata_app, field_order=None):
    doc = _cached_doc(dxf_path)
    entity = doc.entitydb.get(str(handle).upper())
    if entity is None:
        return None
    kind = entity.dxftype()
    info = OrderedDict()
    info["Type"] = kind
    info["Handle"] = entity.dxf.handle
    info["Layer"] = entity.dxf.get("layer", "0")
    aci = entity.dxf.get("color", 256)
    info["Color"] = "ByLayer" if aci == 256 else ("ByBlock" if aci == 0 else f"ACI {aci}")
    info["Linetype"] = entity.dxf.get("linetype", "ByLayer")

    if kind == "LWPOLYLINE":
        pts = entity.get_points("xy")
        info["Closed"] = "Yes" if entity.closed else "No"
        info["Vertices"] = len(pts)
        info["Elevation"] = entity.dxf.get("elevation", 0.0)
        ring = list(pts) + ([pts[0]] if entity.closed and pts else [])
        info["Length"] = sum(math.dist(ring[k], ring[k + 1]) for k in range(len(ring) - 1))
        if entity.closed and len(pts) >= 3:
            info["Area"] = abs(sum(pts[k][0] * pts[(k + 1) % len(pts)][1] - pts[(k + 1) % len(pts)][0] * pts[k][1] for k in range(len(pts)))) / 2
    elif kind == "POINT":
        loc = entity.dxf.location
        info["Position X"], info["Position Y"], info["Position Z"] = loc.x, loc.y, loc.z
    elif kind == "LINE":
        info["Length"] = math.dist(entity.dxf.start, entity.dxf.end)
    elif kind in ("TEXT", "MTEXT"):
        info["Text"] = entity.plain_text() if kind == "MTEXT" else entity.dxf.get("text", "")

    attributes = []
    try:
        if entity.has_xdata(xdata_app):
            attributes = parse_xdata(entity.get_xdata(xdata_app), field_order)
    except Exception:
        attributes = []
    return {"properties": [{"name": k, "value": v} for k, v in info.items()], "xdata_app": xdata_app, "attributes": attributes}
