# ============================================================
# GIS TO DXF CONVERTER ENGINE
# ============================================================

import os
import numbers

import geopandas as gpd
import ezdxf

from pyproj import CRS

from shapely.geometry import (
    Point,
    MultiPoint,
    LineString,
    MultiLineString,
    Polygon,
    MultiPolygon,
    GeometryCollection
)


# ============================================================
# DEFAULT SETTINGS
# ============================================================

XDATA_APP_NAME = "GIS_ATTRIBUTES"


# ============================================================
# CLEAN DXF LAYER NAME
# ============================================================

def clean_layer_name(layer_name):

    layer_name = str(layer_name).strip()

    invalid_characters = [
        "<",
        ">",
        "/",
        "\\",
        '"',
        ":",
        ";",
        "?",
        "*",
        "|",
        "=",
        "'",
        ","
    ]

    for character in invalid_characters:

        layer_name = layer_name.replace(
            character,
            "_"
        )

    if not layer_name:

        layer_name = "GIS_DATA"

    return layer_name


# ============================================================
# GET SHAPEFILE LAYER NAME
# ============================================================

def get_shapefile_layer_name(input_file):

    filename = os.path.basename(input_file)

    layer_name = os.path.splitext(filename)[0]

    return clean_layer_name(layer_name)


# ============================================================
# GET GEOPACKAGE LAYERS
# ============================================================

def get_gpkg_layers(input_file):

    import pyogrio

    layers = pyogrio.list_layers(input_file)

    return [
        row[0]
        for row in layers
    ]


# ============================================================
# READ GIS FILE
# ============================================================

def read_gis_file(input_file, log=print):

    extension = os.path.splitext(
        input_file
    )[1].lower()


    # --------------------------------------------------------
    # SHAPEFILE
    # --------------------------------------------------------

    if extension == ".shp":

        layer_name = get_shapefile_layer_name(
            input_file
        )

        log(
            f"Reading Shapefile: {layer_name}"
        )

        gdf = gpd.read_file(
            input_file
        )

        return [
            (
                layer_name,
                gdf
            )
        ]


    # --------------------------------------------------------
    # GEOPACKAGE
    # --------------------------------------------------------

    elif extension == ".gpkg":

        log("Reading GeoPackage...")

        layer_names = get_gpkg_layers(
            input_file
        )

        if not layer_names:

            raise ValueError(
                "No layers found in GeoPackage."
            )

        result = []

        for layer_name in layer_names:

            log(
                f"Reading layer: {layer_name}"
            )

            gdf = gpd.read_file(
                input_file,
                layer=layer_name
            )

            result.append(
                (
                    layer_name,
                    gdf
                )
            )

        return result


    # --------------------------------------------------------
    # GEOJSON
    # --------------------------------------------------------

    elif extension in [
        ".geojson",
        ".json"
    ]:

        layer_name = os.path.splitext(
            os.path.basename(input_file)
        )[0]

        layer_name = clean_layer_name(
            layer_name
        )

        log(
            f"Reading GeoJSON: {layer_name}"
        )

        gdf = gpd.read_file(
            input_file
        )

        return [
            (
                layer_name,
                gdf
            )
        ]


    else:

        raise ValueError(
            "Unsupported input format.\n\n"
            "Supported formats:\n"
            "SHP\n"
            "GPKG\n"
            "GeoJSON"
        )


# ============================================================
# READ CRS
# ============================================================

def read_input_crs(gdf, layer_name, log=print):

    if gdf.crs is None:

        raise ValueError(
            f"Layer '{layer_name}' does not contain CRS information."
        )

    source_crs = CRS.from_user_input(
        gdf.crs
    )

    epsg_code = source_crs.to_epsg()

    if epsg_code:

        log(
            f"CRS: EPSG:{epsg_code}"
        )

    else:

        log(
            f"CRS: {source_crs.name}"
        )

    return source_crs


# ============================================================
# CHECK CRS CONSISTENCY
# ============================================================

def check_layer_crs_consistency(layers):

    crs_list = []

    for layer_name, gdf in layers:

        if gdf.crs is None:

            raise ValueError(
                f"Layer '{layer_name}' has no CRS."
            )

        crs_object = CRS.from_user_input(
            gdf.crs
        )

        crs_list.append(
            (
                layer_name,
                crs_object
            )
        )


    if len(crs_list) <= 1:

        return


    first_crs = crs_list[0][1]

    for layer_name, crs_object in crs_list[1:]:

        if crs_object != first_crs:

            details = "\n".join(
                f"{name}: {crs}"
                for name, crs in crs_list
            )

            raise ValueError(
                "Different CRS detected between GeoPackage layers.\n\n"
                f"{details}\n\n"
                "The program does not automatically reproject."
            )


# ============================================================
# CREATE DXF
# ============================================================

def create_dxf(dxf_version):

    return ezdxf.new(
        dxf_version
    )


# ============================================================
# CREATE DXF LAYER
# ============================================================

def create_dxf_layer(doc, layer_name):

    layer_name = clean_layer_name(
        layer_name
    )

    if layer_name not in doc.layers:

        doc.layers.add(
            layer_name
        )

    return layer_name


# ============================================================
# REGISTER XDATA APPLICATION
# ============================================================

def register_xdata_app(doc):

    if XDATA_APP_NAME not in doc.appids:

        doc.appids.add(
            XDATA_APP_NAME
        )

    return XDATA_APP_NAME


# ============================================================
# GET ELEVATION
# ============================================================

def get_elevation(
    row,
    elevation_field,
    use_elevation
):

    if not use_elevation:

        return 0.0


    if not elevation_field:

        return 0.0


    if elevation_field not in row.index:

        return 0.0


    value = row[elevation_field]


    if value is None:

        return 0.0


    try:

        return float(value)

    except (
        ValueError,
        TypeError
    ):

        return 0.0


# ============================================================
# ADD XDATA VALUE
# ============================================================

def add_single_xdata_value(
    xdata,
    field_name,
    value
):

    field_name = str(
        field_name
    )


    # NULL
    if value is None:

        xdata.append(
            (
                1000,
                field_name
            )
        )

        xdata.append(
            (
                1000,
                ""
            )
        )

        return


    # BOOLEAN
    if isinstance(value, bool):

        xdata.append(
            (
                1000,
                field_name
            )
        )

        xdata.append(
            (
                1070,
                int(value)
            )
        )

        return


    # INTEGER
    if isinstance(
        value,
        numbers.Integral
    ):

        xdata.append(
            (
                1000,
                field_name
            )
        )

        xdata.append(
            (
                1071,
                int(value)
            )
        )

        return


    # FLOAT
    if isinstance(
        value,
        numbers.Real
    ):

        xdata.append(
            (
                1000,
                field_name
            )
        )

        xdata.append(
            (
                1040,
                float(value)
            )
        )

        return


    # STRING
    text_value = str(value)

    xdata.append(
        (
            1000,
            field_name
        )
    )


    if len(text_value) <= 255:

        xdata.append(
            (
                1000,
                text_value
            )
        )

    else:

        for start in range(
            0,
            len(text_value),
            255
        ):

            chunk = text_value[
                start:start + 255
            ]

            xdata.append(
                (
                    1000,
                    chunk
                )
            )


# ============================================================
# ADD ALL ATTRIBUTES AS XDATA
# ============================================================

def add_attributes_as_xdata(
    entity,
    row,
    app_name
):

    xdata = []

    for field_name in row.index:

        if str(field_name) == "geometry":

            continue

        value = row[field_name]

        add_single_xdata_value(
            xdata,
            field_name,
            value
        )


    if xdata:

        entity.set_xdata(
            app_name,
            xdata
        )


# ============================================================
# ADD POINT
# ============================================================

def add_point(
    msp,
    geometry,
    layer_name,
    elevation,
    attributes,
    app_name
):

    point = msp.add_point(
        (
            geometry.x,
            geometry.y,
            elevation
        ),
        dxfattribs={
            "layer": layer_name
        }
    )

    add_attributes_as_xdata(
        point,
        attributes,
        app_name
    )


# ============================================================
# ADD LINE
# ============================================================

def add_linestring(
    msp,
    geometry,
    layer_name,
    elevation,
    attributes,
    app_name
):

    coordinates = []

    for coordinate in geometry.coords:

        coordinates.append(
            (
                coordinate[0],
                coordinate[1]
            )
        )


    if len(coordinates) < 2:

        return


    polyline = msp.add_lwpolyline(
        coordinates,
        close=False,
        dxfattribs={
            "layer": layer_name
        }
    )


    polyline.dxf.elevation = elevation


    add_attributes_as_xdata(
        polyline,
        attributes,
        app_name
    )


# ============================================================
# ADD POLYGON
# ============================================================

def add_polygon(
    msp,
    geometry,
    layer_name,
    elevation,
    attributes,
    app_name
):

    exterior = [
        (
            coordinate[0],
            coordinate[1]
        )
        for coordinate in geometry.exterior.coords
    ]


    if len(exterior) >= 3:

        polyline = msp.add_lwpolyline(
            exterior,
            close=True,
            dxfattribs={
                "layer": layer_name
            }
        )

        polyline.dxf.elevation = elevation

        add_attributes_as_xdata(
            polyline,
            attributes,
            app_name
        )


    # --------------------------------------------------------
    # HOLES
    # --------------------------------------------------------

    for interior in geometry.interiors:

        hole = [
            (
                coordinate[0],
                coordinate[1]
            )
            for coordinate in interior.coords
        ]

        if len(hole) >= 3:

            polyline = msp.add_lwpolyline(
                hole,
                close=True,
                dxfattribs={
                    "layer": layer_name
                }
            )

            polyline.dxf.elevation = elevation

            add_attributes_as_xdata(
                polyline,
                attributes,
                app_name
            )


# ============================================================
# CONVERT GEOMETRY
# ============================================================

def convert_geometry(
    msp,
    geometry,
    layer_name,
    elevation,
    attributes,
    app_name
):

    if geometry is None:

        return


    if geometry.is_empty:

        return


    geometry_type = geometry.geom_type


    # POINT
    if geometry_type == "Point":

        add_point(
            msp,
            geometry,
            layer_name,
            elevation,
            attributes,
            app_name
        )


    # MULTIPOINT
    elif geometry_type == "MultiPoint":

        for point in geometry.geoms:

            add_point(
                msp,
                point,
                layer_name,
                elevation,
                attributes,
                app_name
            )


    # LINESTRING
    elif geometry_type == "LineString":

        add_linestring(
            msp,
            geometry,
            layer_name,
            elevation,
            attributes,
            app_name
        )


    # MULTILINESTRING
    elif geometry_type == "MultiLineString":

        for line in geometry.geoms:

            add_linestring(
                msp,
                line,
                layer_name,
                elevation,
                attributes,
                app_name
            )


    # POLYGON
    elif geometry_type == "Polygon":

        add_polygon(
            msp,
            geometry,
            layer_name,
            elevation,
            attributes,
            app_name
        )


    # MULTIPOLYGON
    elif geometry_type == "MultiPolygon":

        for polygon in geometry.geoms:

            add_polygon(
                msp,
                polygon,
                layer_name,
                elevation,
                attributes,
                app_name
            )


    # GEOMETRY COLLECTION
    elif geometry_type == "GeometryCollection":

        for part in geometry.geoms:

            convert_geometry(
                msp,
                part,
                layer_name,
                elevation,
                attributes,
                app_name
            )


# ============================================================
# CONVERT ONE LAYER
# ============================================================

def convert_layer(
    doc,
    layer_name,
    gdf,
    app_name,
    elevation_field,
    use_elevation,
    log=print
):

    if gdf.empty:

        log(
            f"Layer '{layer_name}' is empty."
        )

        return 0


    dxf_layer_name = create_dxf_layer(
        doc,
        layer_name
    )

    msp = doc.modelspace()

    converted_count = 0


    for index, row in gdf.iterrows():

        geometry = row.geometry


        if geometry is None:

            continue


        if geometry.is_empty:

            continue


        elevation = get_elevation(
            row,
            elevation_field,
            use_elevation
        )


        convert_geometry(
            msp,
            geometry,
            dxf_layer_name,
            elevation,
            row,
            app_name
        )


        converted_count += 1


        if converted_count % 1000 == 0:

            log(
                f"{layer_name}: "
                f"{converted_count} features converted..."
            )


    log(
        f"{layer_name}: "
        f"{converted_count} features converted."
    )

    return converted_count


# ============================================================
# MAIN CONVERSION FUNCTION
# ============================================================

def convert_gis_to_dxf(
    input_file,
    output_file,
    elevation_field="Elevation",
    use_elevation=True,
    dxf_version="R2018",
    log=print
):

    # --------------------------------------------------------
    # CHECK INPUT
    # --------------------------------------------------------

    if not os.path.exists(input_file):

        raise FileNotFoundError(
            f"Input file does not exist:\n{input_file}"
        )


    # --------------------------------------------------------
    # CREATE OUTPUT FOLDER
    # --------------------------------------------------------

    output_folder = os.path.dirname(
        output_file
    )

    if output_folder:

        os.makedirs(
            output_folder,
            exist_ok=True
        )


    # --------------------------------------------------------
    # READ GIS
    # --------------------------------------------------------

    log("Reading GIS data...")

    layers = read_gis_file(
        input_file,
        log
    )


    log(
        f"Layers found: {len(layers)}"
    )


    # --------------------------------------------------------
    # CRS CHECK
    # --------------------------------------------------------

    log("Checking CRS...")

    check_layer_crs_consistency(
        layers
    )


    for layer_name, gdf in layers:

        crs = read_input_crs(
            gdf,
            layer_name,
            log
        )

        epsg = crs.to_epsg()

        if epsg:

            log(
                f"{layer_name}: EPSG:{epsg}"
            )


    log(
        "CRS transformation: NOT PERFORMED"
    )

    log(
        "Original GIS coordinates will be preserved."
    )


    # --------------------------------------------------------
    # CREATE DXF
    # --------------------------------------------------------

    log("Creating DXF...")

    doc = create_dxf(
        dxf_version
    )


    # --------------------------------------------------------
    # XDATA
    # --------------------------------------------------------

    app_name = register_xdata_app(
        doc
    )


    # --------------------------------------------------------
    # CONVERT LAYERS
    # --------------------------------------------------------

    total_features = 0

    for layer_name, gdf in layers:

        log(
            f"Processing layer: {layer_name}"
        )

        count = convert_layer(
            doc,
            layer_name,
            gdf,
            app_name,
            elevation_field,
            use_elevation,
            log
        )

        total_features += count


    # --------------------------------------------------------
    # SAVE
    # --------------------------------------------------------

    log("Saving DXF...")

    doc.saveas(
        output_file
    )


    log(
        f"Total features converted: {total_features}"
    )

    log(
        f"Output: {output_file}"
    )

    log(
        "Conversion completed successfully."
    )

    return output_file