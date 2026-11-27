"""
Conversion package.

`converter.py` is your existing GIS TO DXF CONVERTER ENGINE (Tool/converter.py),
copied byte-for-byte. The web app only *calls* it - it never patches it - so you
can keep improving converter.py and drop the new version in here.

Functions used by the web app:
    read_gis_file(input_file, log)                 -> [(layer_name, GeoDataFrame), ...]
    check_layer_crs_consistency(layers)            -> raises ValueError on mismatch
    convert_gis_to_dxf(input_file, output_file,
                       elevation_field, use_elevation,
                       dxf_version, log)           -> output_file
    clean_layer_name(name), XDATA_APP_NAME
"""

from .converter import (  # noqa: F401
    XDATA_APP_NAME,
    check_layer_crs_consistency,
    clean_layer_name,
    convert_gis_to_dxf,
    read_gis_file,
)

SUPPORTED_EXTENSIONS = (".shp", ".gpkg", ".geojson", ".json")
