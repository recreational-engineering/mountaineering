"""Turns the official nature reserves, national parks and national nature monuments of Bavaria
(Bayerisches Landesamt für Umwelt, CC BY 4.0) into input for scripts/build-places.mjs, and lists
them for the tests:

  for f in nsg nlp nationale_naturmonumente; do
    curl -O "https://www.lfu.bayern.de/gdi/dls/daten/schutzgebiete/${f}_epsg4258_shp.zip"
  done
  pip install pyshp==3.2.1 shapely==2.1.2
  python scripts/read-bavarian-reserves.py bavaria.geojsonseq src/__tests__/fixtures/bavarian-reserves.json *_epsg4258_shp.zip
"""

import json
import sys

import shapefile
import shapely

# The northern end of the map, see ALPS_MAX_BOUNDS
NORTH = 49.2
TITLES = {"NSG": "Naturschutzgebiet", "NAP": "Nationalpark", "NNM": "Nationales Naturmonument"}

out, fixture, *archives = sys.argv[1:]
known = []
with open(out, "w") as file:
    for archive in archives:
        for item in shapefile.Reader(archive, encoding="utf-8").iterShapeRecords():
            row = item.record
            shape = shapely.make_valid(shapely.geometry.shape(item.shape.__geo_interface__))
            polygons = [p for p in shapely.get_parts(shape) if p.geom_type == "Polygon"]
            shape = shapely.MultiPolygon(polygons)
            if row["status"] != "aktuell" or shape.bounds[1] > NORTH:
                continue
            tags = {"lfu_id": row["id"], "boundary": "protected_area", "name": row["name"], "protection_title": TITLES[row["id"][:3]]}
            geometry = shapely.geometry.mapping(shape)
            file.write(json.dumps({"type": "Feature", "geometry": geometry, "properties": tags}, ensure_ascii=False) + "\n")
            # A spot well inside of the largest part
            spot = shapely.maximum_inscribed_circle(max(polygons, key=lambda p: p.area)).coords[0]
            known.append([row["id"], row["name"], *(round(v, 5) for v in spot)])
with open(fixture, "w") as file:
    file.write("[\n" + ",\n".join(json.dumps(k, ensure_ascii=False) for k in sorted(known)) + "\n]\n")
print(f"{len(known)} reserves")
