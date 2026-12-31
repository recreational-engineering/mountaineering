package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"math"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// Road classes, highest first. The links count as roads of their own.
const (
	motorway = iota
	trunk
	primary
	secondary
	tertiary
	motorwayLink
	link
	unclassified
	residential
	service
	livingStreet
	track
	ferry
)

var classOf = map[string]uint8{
	"motorway": motorway, "trunk": trunk, "primary": primary, "secondary": secondary, "tertiary": tertiary,
	"motorway_link": motorwayLink, "trunk_link": link, "primary_link": link, "secondary_link": link, "tertiary_link": link,
	"unclassified": unclassified, "road": unclassified, "residential": residential, "service": service, "living_street": livingStreet,
}

// isMain tells whether a road is part of the network that is kept everywhere.
func isMain(c uint8) bool { return c <= link || c == ferry }

type way struct {
	id          int64
	class       uint8
	destination bool
	tunnel      bool
	noWinter    bool
	forward     bool
	backward    bool
	urban       bool // tagged as urban
	long        bool // a service road that leads somewhere
	limitF      int16
	limitB      int16
	cap         int16 // by surface, 0 = none
	season      int16 // index in seasons + 1
	minutes     float32
	name        string
	ref         string
	nodes       []int64
	c           []int32 // lon, lat, ... in 1e-7 degrees
}

type season struct {
	Name  string `json:"name"`
	From  string `json:"from"`
	Until string `json:"until"`
}

// eachLine calls f on several cores with the lines of a file. The line is only valid during the call.
func eachLine(path string, worker func() (line func([]byte), done func())) {
	f, err := os.Open(path)
	check(err)
	defer f.Close()
	jobs := make(chan []byte, 8)
	var wg sync.WaitGroup
	var mu sync.Mutex
	for range runtime.NumCPU() {
		wg.Go(func() {
			line, done := worker()
			for b := range jobs {
				for len(b) > 0 {
					i := bytes.IndexByte(b, '\n')
					if i < 0 {
						i = len(b) - 1
					}
					if i > 0 {
						line(b[:i])
					}
					b = b[i+1:]
				}
			}
			mu.Lock()
			done()
			mu.Unlock()
		})
	}
	r := bufio.NewReaderSize(f, 1<<20)
	for {
		buf := make([]byte, 16<<20)
		n, err := io.ReadFull(r, buf)
		buf = buf[:n]
		if err == nil {
			rest, _ := r.ReadBytes('\n')
			buf = append(buf, rest...)
		}
		if n > 0 {
			jobs <- buf
		}
		if err != nil {
			break
		}
	}
	close(jobs)
	wg.Wait()
}

// scanTags reads the object after `"t":` without the cost of a full JSON parser.
func scanTags(b []byte, t map[string]string) (rest []byte) {
	clear(t)
	i := bytes.Index(b, []byte(`"t":{`))
	if i < 0 {
		return b
	}
	b = b[i+5:]
	str := func() string {
		b = b[1:]
		for i := 0; ; i++ {
			switch b[i] {
			case '\\':
				j := i
				for b[j] != '"' {
					if b[j] == '\\' {
						j++
					}
					j++
				}
				var s string
				check(json.Unmarshal([]byte(`"`+string(b[:j])+`"`), &s))
				b = b[j+1:]
				return s
			case '"':
				s := string(b[:i])
				b = b[i+1:]
				return s
			}
		}
	}
	for b[0] != '}' {
		if b[0] == ',' {
			b = b[1:]
		}
		k := str()
		b = b[1:]
		t[k] = str()
	}
	return b
}

func scanInts(b []byte, key string, out []int64) []int64 {
	out = out[:0]
	i := bytes.Index(b, []byte(key))
	if i < 0 {
		return out
	}
	var v int64
	neg := false
	for _, c := range b[i+len(key):] {
		switch {
		case c == '-':
			neg = true
		case c >= '0' && c <= '9':
			v = v*10 + int64(c-'0')
		default:
			if neg {
				v = -v
			}
			out = append(out, v)
			v, neg = 0, false
			if c == ']' {
				return out
			}
		}
	}
	return out
}

const (
	accessNo = iota
	accessDestination
	accessYes
)

func accessValue(v string) int {
	best := accessNo
	for _, p := range strings.FieldsFunc(v, func(r rune) bool { return r == ';' || r == ',' || r == '|' }) {
		switch strings.TrimSpace(p) {
		case "yes", "permissive", "designated", "public", "toll", "unknown", "discouraged", "allowed", "official":
			return accessYes
		case "destination", "visitors", "guests", "tourists", "hikers":
			best = accessDestination
		}
	}
	return best
}

// carAccess follows the most specific tag. tagged is false when nothing is said.
func carAccess(t map[string]string) (a int, tagged bool) {
	for _, k := range []string{"motorcar", "motor_vehicle", "vehicle", "access"} {
		if v := t[k]; v != "" {
			return accessValue(v), true
		}
	}
	return accessYes, false
}

const noLimit = 999

func parseLimit(v string) (kmh int16, urban bool) {
	switch {
	case v == "":
		return 0, false
	case v == "none":
		return noLimit, false
	case strings.HasSuffix(v, "urban"):
		return 50, true
	case strings.HasSuffix(v, "rural"), strings.HasSuffix(v, "motorway"), strings.HasSuffix(v, "trunk"):
		return 0, false
	case v == "walk" || strings.Contains(v, "living_street"):
		return 8, true
	case strings.Contains(strings.ToLower(v), "zone"):
		return 30, true
	}
	n, i := 0, 0
	for i < len(v) && v[i] >= '0' && v[i] <= '9' {
		n = n*10 + int(v[i]-'0')
		i++
	}
	if n < 5 || n > 200 {
		return 0, false
	}
	return int16(n), n <= 50
}

func surfaceCap(t map[string]string) int16 {
	switch strings.Split(t["surface"], ";")[0] {
	case "gravel", "unpaved", "compacted", "dirt", "ground", "fine_gravel", "earth", "pebblestone", "grass", "rock", "sand", "mud":
		return 40
	case "cobblestone", "sett", "unhewn_cobblestone":
		return 30
	}
	return 0
}

func parseDuration(v string) float32 {
	p := strings.Split(v, ":")
	m := 0.0
	for _, s := range p[:min(2, len(p))] {
		n, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return 0
		}
		m = m*60 + n
	}
	return float32(m)
}

func parseWay(t map[string]string, isTrail bool) (w way, ok bool) {
	c, known := classOf[t["highway"]]
	a, tagged := carAccess(t)
	switch {
	case t["area"] == "yes":
		return
	case isTrail:
		if t["highway"] != "track" || !tagged || a == accessNo {
			return
		}
		c = track
	case t["route"] == "ferry" || t["route"] == "shuttle_train":
		// Only where cars are named as passengers
		if t["route"] == "ferry" && (!tagged || (t["motorcar"] == "" && t["motor_vehicle"] == "" && t["vehicle"] == "")) {
			return
		}
		c = ferry
		w.minutes = parseDuration(t["duration"])
	case !known:
		return
	}
	if a == accessNo {
		return
	}
	w.class = c
	w.destination = a == accessDestination
	w.tunnel = t["tunnel"] != "" && t["tunnel"] != "no"
	w.name, w.ref = t["name"], t["ref"]
	w.cap = surfaceCap(t)
	w.long = t["service"] == ""
	l, u := parseLimit(t["maxspeed"])
	w.limitF, w.limitB, w.urban = l, l, u
	if f, u := parseLimit(t["maxspeed:forward"]); f > 0 {
		w.limitF, w.urban = f, w.urban || u
	}
	if f, u := parseLimit(t["maxspeed:backward"]); f > 0 {
		w.limitB, w.urban = f, w.urban || u
	}
	w.forward, w.backward = true, true
	switch t["oneway"] {
	case "yes", "1", "true":
		w.backward = false
	case "-1", "reverse":
		w.forward = false
	case "":
		if c == motorway || t["junction"] == "roundabout" || t["junction"] == "circular" {
			w.backward = false
		}
	}
	w.season = seasonFromTags(t)
	w.noWinter = t["winter_service"] == "no"
	return w, true
}

type grid struct {
	cell float64
	w, h int
}

const west, south, east, north = 4.5, 43.5, 17.5, 50.2

func newGrid(cell float64) grid {
	return grid{cell, int((east-west)/cell) + 1, int((north-south)/cell) + 1}
}
func (g grid) at(lon, lat float64) int {
	x := min(max(int((lon-west)/g.cell), 0), g.w-1)
	y := min(max(int((lat-south)/g.cell), 0), g.h-1)
	return y*g.w + x
}

// Metres of residential road per cell of about 250 m, to find built-up areas.
var builtGrid = newGrid(0.0025)

func deg(v int32) float64 { return float64(v) / 1e7 }

func metres(lon1, lat1, lon2, lat2 float64) float64 {
	x := (lon2 - lon1) * 111320 * math.Cos((lat1+lat2)/2*math.Pi/180)
	y := (lat2 - lat1) * 111200
	return math.Hypot(x, y)
}

func loadRoads(path string, trails string, al *alps) (ways []way, built []float32) {
	built = make([]float32, builtGrid.w*builtGrid.h)
	reader := func(isTrail bool) func() (func([]byte), func()) {
		return func() (func([]byte), func()) {
			t := map[string]string{}
			var ns, cs []int64
			var out []way
			own := make([]float32, len(built))
			return func(b []byte) {
					if isTrail && !bytes.Contains(b, []byte(`"track"`)) {
						return
					}
					rest := scanTags(b, t)
					h := t["highway"]
					if h == "residential" || h == "living_street" {
						cs = scanInts(rest, `"c":[`, cs)
						for i := 2; i+1 < len(cs); i += 2 {
							x, y := float64(cs[i])/1e7, float64(cs[i+1])/1e7
							own[builtGrid.at(x, y)] += float32(metres(float64(cs[i-2])/1e7, float64(cs[i-1])/1e7, x, y))
						}
					}
					w, ok := parseWay(t, isTrail)
					if !ok {
						return
					}
					cs = scanInts(rest, `"c":[`, cs)
					if len(cs) < 4 {
						return
					}
					if !isMain(w.class) && !al.near(float64(cs[0])/1e7, float64(cs[1])/1e7) &&
						!al.near(float64(cs[len(cs)-2])/1e7, float64(cs[len(cs)-1])/1e7) {
						return
					}
					ns = scanInts(rest, `"n":[`, ns)
					w.id = lineID(b)
					w.nodes = append([]int64(nil), ns...)
					w.c = make([]int32, len(cs))
					for i, v := range cs {
						w.c[i] = int32(v)
					}
					out = append(out, w)
				}, func() {
					ways = append(ways, out...)
					for i, v := range own {
						built[i] += v
					}
				}
		}
	}
	eachLine(path, reader(false))
	eachLine(trails, reader(true))
	sort.Slice(ways, func(i, j int) bool { return ways[i].id < ways[j].id })
	return
}

// lineID reads the number at the start of `{"id":123,`.
func lineID(b []byte) (n int64) {
	for _, c := range b[len(`{"id":`):] {
		if c < '0' || c > '9' {
			break
		}
		n = n*10 + int64(c-'0')
	}
	return
}

type poi struct {
	ID   int64             `json:"id"`
	OSM  string            `json:"osm"`
	Lon  float64           `json:"lon"`
	Lat  float64           `json:"lat"`
	Area float64           `json:"area_m2"`
	T    map[string]string `json:"t"`
}

func loadPois(path string, keep func(*poi) bool) (out []poi) {
	eachLine(path, func() (func([]byte), func()) {
		var own []poi
		return func(b []byte) {
			var p poi
			check(json.Unmarshal(b, &p))
			if keep(&p) {
				own = append(own, p)
			}
		}, func() { out = append(out, own...) }
	})
	return
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}
