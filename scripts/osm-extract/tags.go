package main

import "strings"

type tags map[string]string

func set(s string) map[string]bool {
	m := map[string]bool{}
	for _, k := range strings.Fields(s) {
		m[k] = true
	}
	return m
}

var (
	roadHw   = set("motorway motorway_link trunk trunk_link primary primary_link secondary secondary_link tertiary tertiary_link unclassified residential living_street road")
	trailHw  = set("path footway bridleway steps track via_ferrata cycleway pedestrian")
	pisteWay = set("skitour hike downhill connection")
	hikeRt   = set("hiking foot via_ferrata")
	// Any object without one of these keys is dropped before its tags are decoded.
	interest = set("highway route piste:type natural water tourism amenity shelter_type public_transport railway aerialway mountain_pass place service")

	roadKeys  = set("highway maxspeed maxspeed:forward maxspeed:backward maxspeed:conditional oneway oneway:conditional junction toll access motor_vehicle motorcar vehicle seasonal winter_service snowplowing surface tracktype smoothness ref name route duration interval opening_hours access:conditional motor_vehicle:conditional motorcar:conditional vehicle:conditional tunnel bridge service foot incline lanes area railway")
	trailKeys = set("highway sac_scale trail_visibility via_ferrata_scale assisted_trail surface smoothness access access:conditional foot foot:conditional bicycle motor_vehicle name name:de name:en name:it name:fr name:sl ref informal winter snowmobile ski ski:type piste:type seasonal tracktype incline width bridge tunnel ladder rungs safety_rope ford footway area hiking operator osmc:symbol wheelchair climbing abandoned disused winter_service")
	parkKeys  = set("amenity name access fee charge capacity surface parking park_ride maxstay opening_hours seasonal supervised operator hiking website ref description")
	stopKeys  = set("name name:de name:it name:fr ref highway railway public_transport amenity aerialway bus train tram ferry operator network uic_ref uic_name ele wikidata station place population usage")
	waterKeys = set("natural water name name:de name:it name:fr name:en name:sl ele wikidata wikipedia intermittent type access")
	dropKeys  = set("source created_by note fixme FIXME attribution")
)

func pick(t tags, keys map[string]bool) tags {
	o := tags{}
	for k, v := range t {
		if keys[k] {
			o[k] = v
		}
	}
	return o
}
func most(t tags) tags {
	o := tags{}
	for k, v := range t {
		if !dropKeys[k] && !strings.HasPrefix(k, "source:") && !strings.HasPrefix(k, "note:") && !strings.HasPrefix(k, "seamark") {
			o[k] = v
		}
	}
	return o
}

func isRoad(t tags) bool {
	return roadHw[t["highway"]]
}
func isCarCarrier(t tags) bool {
	return t["route"] == "ferry" || t["route"] == "shuttle_train" || t["service"] == "car_shuttle" || t["railway"] == "car_shuttle"
}

// service roads are kept unless they are a driveway or an aisle without a name
func isService(t tags) bool {
	if t["highway"] != "service" {
		return false
	}
	switch t["service"] {
	case "driveway", "parking_aisle", "drive-through", "drive_through", "emergency_access":
		return t["name"] != ""
	}
	return true
}
func isTrail(t tags) bool {
	return trailHw[t["highway"]] && t["footway"] != "sidewalk" && t["cycleway"] != "sidewalk"
}
func isPiste(t tags) bool {
	for _, p := range strings.Split(t["piste:type"], ";") {
		if pisteWay[strings.TrimSpace(p)] {
			return true
		}
	}
	return false
}
func isSkitour(t tags) bool { return strings.Contains(t["piste:type"], "skitour") }

func parkingOK(t tags) bool {
	if t["amenity"] != "parking" {
		return false
	}
	switch t["access"] {
	case "private", "customers", "no", "employees", "residents", "permit", "delivery":
		return false
	}
	switch t["parking"] {
	case "underground", "multi-storey", "garage", "garage_boxes", "carports", "sheds", "rooftop":
		return false
	}
	return true
}

// poiKind names the POI layer, or "". areas: also the kinds that only make sense as an area.
func poiKind(t tags, area bool) string {
	switch t["natural"] {
	case "peak", "volcano", "saddle":
		return "peaks"
	case "water":
		if area && t["name"] != "" {
			switch t["water"] {
			case "river", "canal", "stream", "ditch", "wastewater", "basin", "fountain", "moat", "lock":
			default:
				return "lakes"
			}
		}
	case "glacier":
		if area {
			return "glaciers"
		}
	}
	switch {
	case t["mountain_pass"] == "yes" && !area:
		return "peaks"
	case t["tourism"] == "alpine_hut" || t["tourism"] == "wilderness_hut" || t["shelter_type"] == "basic_hut":
		return "huts"
	case parkingOK(t):
		return "parkings"
	case t["aerialway"] == "station",
		t["railway"] == "station" || t["railway"] == "halt" || t["railway"] == "tram_stop",
		t["highway"] == "bus_stop", t["amenity"] == "bus_station", t["public_transport"] == "station":
		return "stops"
	}
	if !area {
		switch t["place"] {
		case "city", "town", "village", "hamlet":
			return "places"
		}
	}
	return ""
}
func poiTags(kind string, t tags) tags {
	switch kind {
	case "parkings":
		return pick(t, parkKeys)
	case "stops", "places":
		return pick(t, stopKeys)
	case "lakes":
		return pick(t, waterKeys)
	}
	return most(t)
}

// relKind names the relation layer, or "".
func relKind(t tags) string {
	switch {
	case t["type"] == "multipolygon":
		if k := poiKind(t, true); k != "" {
			return k
		}
		if isPiste(t) {
			return "ski"
		}
	case isCarCarrier(t):
		return "carferry"
	case isPiste(t) || t["route"] == "piste" || t["route"] == "ski" || t["route"] == "skitour":
		return "ski"
	}
	for _, r := range strings.Split(t["route"], ";") {
		if hikeRt[strings.TrimSpace(r)] && (t["type"] == "route" || t["type"] == "superroute") {
			return "hiking"
		}
	}
	return ""
}
func wantWay(t tags) bool {
	return isRoad(t) || isService(t) || isTrail(t) || isPiste(t) || isCarCarrier(t) || poiKind(t, true) != ""
}
