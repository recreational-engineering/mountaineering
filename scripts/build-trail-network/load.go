package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// Kinds of ways. The same numbers are in src/tour/trail-network.ts.
const (
	kPath = iota
	kTrack
	kRoad
	kFerrata
	kSkitour
	kPiste
	kBigRoad
)

// An attribute set: bits 0-2 kind, 3-5 SAC grade, 6-7 ski (1 tour line, 2 piste), 8 hard to see, 9 glacier.
type attr uint16

const (
	badVisibility attr = 1 << 8
	onGlacier     attr = 1 << 9
)

func (a attr) kind() int { return int(a & 7) }
func (a attr) ski() int  { return int(a >> 6 & 3) }

type way struct {
	id    int64
	nodes []int32
	attr  attr
	// Bridges and tunnels do not follow the ground and do not meet the ways that they cross
	structure bool
}

type osmWay struct {
	id        int64
	ids       []int64
	coords    []int32
	attr      attr
	structure bool
}

type tags map[string]string

func (t tags) has(key string, values ...string) bool {
	for v := range strings.SplitSeq(t[key], ";") {
		if v = strings.TrimSpace(v); v != "" && slices.Contains(values, v) {
			return true
		}
	}
	return false
}

// eachLine calls fn for every line, in parallel and in no fixed order.
func eachLine(path string, fn func(worker int, line []byte)) {
	f, err := os.Open(path)
	check(err)
	defer f.Close()
	chunks := make(chan []byte, 8)
	var wg sync.WaitGroup
	for w := range runtime.NumCPU() {
		wg.Go(func() {
			for chunk := range chunks {
				for len(chunk) > 0 {
					line, rest, _ := bytes.Cut(chunk, []byte{'\n'})
					if len(line) > 1 {
						fn(w, line)
					}
					chunk = rest
				}
			}
		})
	}
	r := bufio.NewReaderSize(f, 1<<20)
	for {
		buf := make([]byte, 4<<20)
		n, err := io.ReadFull(r, buf)
		buf = buf[:n]
		if n > 0 && err == nil {
			tail, _ := r.ReadBytes('\n')
			buf = append(buf, tail...)
		}
		if n > 0 {
			chunks <- buf
		}
		if err != nil {
			break
		}
	}
	close(chunks)
	wg.Wait()
}

func parseInts[T int32 | int64](b []byte, out []T) []T {
	for i := 0; i < len(b); {
		neg := b[i] == '-'
		if neg {
			i++
		}
		var v int64
		for i < len(b) && b[i] >= '0' && b[i] <= '9' {
			v = v*10 + int64(b[i]-'0')
			i++
		}
		if neg {
			v = -v
		}
		out = append(out, T(v))
		i++
	}
	return out
}

// between returns the text of the last list after key.
func between(line []byte, key string) []byte {
	i := bytes.LastIndex(line, []byte(key))
	if i < 0 {
		return nil
	}
	rest := line[i+len(key):]
	return rest[:bytes.IndexByte(rest, ']')]
}

func parseWay(line []byte, reg *region) (osmWay, tags, bool) {
	var w osmWay
	w.coords = parseInts[int32](between(line, `"c":[`), nil)
	inside := false
	for i := 0; i+1 < len(w.coords) && !inside; i += 2 {
		inside = reg.has(float64(w.coords[i])/1e7, float64(w.coords[i+1])/1e7)
	}
	if !inside || len(w.coords) < 4 {
		return w, nil, false
	}
	var head struct {
		ID int64 `json:"id"`
		T  tags  `json:"t"`
	}
	check(json.Unmarshal(line, &head))
	w.id = head.ID
	w.ids = parseInts[int64](between(line, `"n":[`), nil)
	return w, head.T, len(w.ids)*2 == len(w.coords)
}

var sacGrades = map[string]attr{
	"strolling": 1, "hiking": 1, "mountain_hiking": 2, "demanding_mountain_hiking": 3,
	"alpine_hiking": 4, "demanding_alpine_hiking": 5, "difficult_alpine_hiking": 6,
}

// classify gives the attributes of a highway, or false for a way that nobody should walk on.
func classify(t tags) (attr, bool) {
	walk := t.has("foot", "yes", "designated", "permissive", "official", "destination")
	if t.has("foot", "no", "private") || !walk && t.has("access", "no", "private", "military") {
		return 0, false
	}
	if t["area"] == "yes" || t["footway"] == "sidewalk" || t["indoor"] == "yes" || t["service"] == "parking_aisle" && !walk {
		return 0, false
	}
	var kind attr
	switch strings.TrimSuffix(t["highway"], "_link") {
	case "path", "footway", "steps", "pedestrian", "bridleway":
		kind = kPath
	case "via_ferrata":
		kind = kFerrata
	case "track", "cycleway":
		kind = kTrack
	case "unclassified", "residential", "service", "tertiary", "living_street", "road":
		kind = kRoad
		for _, key := range []string{"access", "vehicle", "motor_vehicle", "motorcar"} {
			if t.has(key, "no", "private", "agricultural", "forestry", "permit", "delivery") && !t.has(key, "yes") {
				kind = kTrack // Closed to cars, so for walkers it is like a forest road
			}
		}
	case "secondary", "primary":
		if t["tunnel"] != "" && t["tunnel"] != "no" {
			return 0, false
		}
		kind = kBigRoad
	default:
		return 0, false
	}
	var sac attr
	for v := range strings.SplitSeq(t["sac_scale"], ";") {
		sac = max(sac, sacGrades[strings.TrimSpace(v)])
	}
	if scale := strings.TrimSpace(t["via_ferrata_scale"]); scale != "" && kind != kRoad && kind != kTrack {
		if strings.HasPrefix(scale, "0") || scale == "A" || scale == "1" {
			if kind != kFerrata {
				sac = max(sac, 4)
			}
		} else {
			kind = kFerrata
		}
	}
	a := kind | sac<<3
	if t.has("trail_visibility", "bad", "horrible", "no") {
		a |= badVisibility
	}
	return a, true
}

func isStructure(t tags) bool {
	return t["bridge"] != "" && t["bridge"] != "no" || t["tunnel"] != "" && t["tunnel"] != "no"
}

func skiType(t tags) attr {
	switch {
	case t["area"] == "yes":
		return 0
	case t.has("piste:type", "skitour"):
		return 1
	case t.has("piste:type", "downhill", "connection", "hike", "sled", "snowshoe"):
		return 2
	}
	return 0
}

type network struct {
	reg      *region
	ways     []way
	lon, lat []int32 // By node number, 1e-7 degrees
}

func loadNetwork(dir string, reg *region) *network {
	ski := map[int64]attr{}
	var mu sync.Mutex
	eachLine(dir+"/rel_ski.ndjson", func(_ int, line []byte) {
		var rel struct {
			T tags
			M [][]any
		}
		check(json.Unmarshal(line, &rel))
		if !rel.T.has("piste:type", "skitour") {
			return
		}
		mu.Lock()
		for _, m := range rel.M {
			if m[0] == "w" {
				ski[int64(m[1].(float64))] = 1
			}
		}
		mu.Unlock()
	})
	// Ski ways without a highway tag become ways of their own, unless they are areas
	own := map[int64]osmWay{}
	for _, name := range []string{"ski", "member_ways"} {
		eachLine(dir+"/"+name+".ndjson", func(_ int, line []byte) {
			w, t, ok := parseWay(line, reg)
			if !ok {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			flag := skiType(t)
			if ski[w.id] == 1 {
				flag = 1
			}
			if flag == 0 {
				return
			}
			ski[w.id] = flag
			if t["highway"] != "" || w.ids[0] == w.ids[len(w.ids)-1] && flag == 2 {
				return
			}
			w.attr = kSkitour | 1<<6
			if flag == 2 {
				w.attr = kPiste | 2<<6
			}
			w.structure = isStructure(t)
			own[w.id] = w
		})
	}
	logf("ski: %d flagged ways, %d of them without a road or path", len(ski), len(own))

	parts := make([][]osmWay, runtime.NumCPU())
	for _, name := range []string{"trails", "roads"} {
		eachLine(dir+"/"+name+".ndjson", func(worker int, line []byte) {
			w, t, ok := parseWay(line, reg)
			if !ok {
				return
			}
			if w.attr, ok = classify(t); !ok {
				return
			}
			w.attr |= ski[w.id] << 6
			w.structure = isStructure(t)
			parts[worker] = append(parts[worker], w)
		})
		logf("read %s", name)
	}
	all := make([]osmWay, 0, len(own))
	for _, w := range own {
		all = append(all, w)
	}
	for _, p := range parts {
		all = append(all, p...)
	}
	slices.SortFunc(all, func(a, b osmWay) int { return int(a.id - b.id) })
	return number(all, reg)
}

// number replaces OSM ids by positions in one table.
func number(all []osmWay, reg *region) *network {
	total := 0
	for _, w := range all {
		total += len(w.ids)
	}
	ids := make([]int64, 0, total)
	for _, w := range all {
		ids = append(ids, w.ids...)
	}
	slices.Sort(ids)
	ids = slices.Clone(slices.Compact(ids))
	n := &network{reg: reg, ways: make([]way, len(all)), lon: make([]int32, len(ids)), lat: make([]int32, len(ids))}
	parallel(len(all), 256, func(i int) {
		w := &all[i]
		nodes := make([]int32, len(w.ids))
		for j, id := range w.ids {
			at, _ := slices.BinarySearch(ids, id)
			nodes[j] = int32(at)
			n.lon[at], n.lat[at] = w.coords[2*j], w.coords[2*j+1]
		}
		n.ways[i] = way{w.id, nodes, w.attr, w.structure}
		w.ids, w.coords = nil, nil
	})
	km := make([]float64, 8)
	for _, w := range n.ways {
		for i := 1; i < len(w.nodes); i++ {
			km[w.attr.kind()] += n.dist(w.nodes[i-1], w.nodes[i]) / 1000
		}
	}
	logf("network: %d ways, %d nodes, km by kind %.0f", len(n.ways), len(ids), km)
	return n
}

type poi struct {
	Lon, Lat float64
	Area     float64 `json:"area_m2"`
	T        tags
}

func loadPois(path string, reg *region) []poi {
	var out []poi
	var mu sync.Mutex
	eachLine(path, func(_ int, line []byte) {
		var p poi
		check(json.Unmarshal(line, &p))
		if reg.has(p.Lon, p.Lat) {
			mu.Lock()
			out = append(out, p)
			mu.Unlock()
		}
	})
	slices.SortFunc(out, func(a, b poi) int {
		if a.Lon != b.Lon {
			return cmpFloat(a.Lon, b.Lon)
		}
		return cmpFloat(a.Lat, b.Lat)
	})
	return out
}

func cmpFloat(a, b float64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// parseEle reads heights like "2299", "2299.5" and "2 299 m". Zero means unknown.
func parseEle(s string) float64 {
	s = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(s), "m"))
	v, err := strconv.ParseFloat(strings.ReplaceAll(strings.ReplaceAll(s, " ", ""), ",", "."), 64)
	if err != nil || v < 50 || v > 4810 {
		return 0
	}
	return v
}
