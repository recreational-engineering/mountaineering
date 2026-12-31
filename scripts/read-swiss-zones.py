"""Turns the Swiss wildlife protection areas of the Federal Office for the Environment (BAFU), with
their allowed winter routes, into input for scripts/build-places.mjs:

  curl -O https://data.geo.admin.ch/ch.bafu.wrz-jagdbanngebiete_select/wrz-jagdbanngebiete_select/wrz-jagdbanngebiete_select_2056.gdb.zip
  pip install pyogrio==0.13.0 pyproj==3.8.0 shapely==2.1.2
  python scripts/read-swiss-zones.py wrz-jagdbanngebiete_select_2056.gdb.zip swiss-zones.geojsonseq
"""

import json
import sys

import pyogrio
import pyogrio.raw
import shapely
from pyproj import Transformer

source, out = f"/vsizip/{sys.argv[1]}", sys.argv[2]
to_wgs84 = Transformer.from_crs(2056, 4326, always_xy=True).transform
layers = [name for name, _ in pyogrio.list_layers(source)]


def read(ending):
    layer = next(name for name in layers if name.rstrip("0123456789_").endswith(ending))
    meta, _, shapes, columns = pyogrio.raw.read(source, layer=layer, force_2d=True)
    for i, shape in enumerate(shapes):
        geometry = shapely.transform(shapely.from_wkb(shape), to_wgs84, interleaved=False)
        yield shapely.geometry.mapping(geometry), {name: column[i] for name, column in zip(meta["fields"], columns)}


with open(out, "w") as file:

    def write(geometry, **properties):
        file.write(json.dumps({"type": "Feature", "geometry": geometry, "properties": properties}) + "\n")

    zones = routes = 0
    for geometry, row in read("Wildtierschutzgebiet"):
        write(geometry, bafu_rule=row["Bestimmungen"], name=row["Name"], website=row["RefKanton"])
        zones += 1
    for geometry, row in read("Routennetz"):
        # Others are lifts, or routes that are closed or open on some days only
        if row["Wegtyp"] == "W1" and not row["Einschraenkung"]:
            write(geometry, bafu_route=row["Wegtyp"])
            routes += 1
print(f"{zones} zones, {routes} routes")
