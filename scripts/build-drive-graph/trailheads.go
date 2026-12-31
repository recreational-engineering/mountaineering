package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
)

type trailhead struct {
	Lon      float64 `json:"lon"`
	Lat      float64 `json:"lat"`
	Name     string  `json:"name"`
	Capacity int     `json:"capacity,omitempty"`
	Fee      string  `json:"fee,omitempty"`
	RoadLon  float64 `json:"roadLon"`
	RoadLat  float64 `json:"roadLat"`
	OSM      string  `json:"osm"`

	edge  int32
	at    float64 // metres from the start of the edge
	score float64
	node  int32
	road  string
	named bool
}

// spots finds the points near a line.
type spots struct {
	lon, lat []float64
	g        grid
	cells    map[int][]int32
}

func newSpots(lon, lat []float64) *spots {
	s := &spots{lon, lat, newGrid(0.005), map[int][]int32{}}
	for i := range lon {
		c := s.g.at(lon[i], lat[i])
		s.cells[c] = append(s.cells[c], int32(i))
	}
	return s
}

// each calls f with every spot within r metres of a line, with the distance and the part of the line before it.
func (s *spots) each(x1, y1, x2, y2, r float64, f func(i int32, d, part float64)) {
	k := math.Cos(y1 * math.Pi / 180)
	rx, ry := r/(111320*k), r/111200
	ax, ay := int((min(x1, x2)-rx-west)/s.g.cell), int((min(y1, y2)-ry-south)/s.g.cell)
	bx, by := int((max(x1, x2)+rx-west)/s.g.cell), int((max(y1, y2)+ry-south)/s.g.cell)
	for y := max(ay, 0); y <= min(by, s.g.h-1); y++ {
		for x := max(ax, 0); x <= min(bx, s.g.w-1); x++ {
			for _, i := range s.cells[y*s.g.w+x] {
				px, py := (s.lon[i]-x1)*111320*k, (s.lat[i]-y1)*111200
				dx, dy := (x2-x1)*111320*k, (y2-y1)*111200
				p := 0.0
				if l := dx*dx + dy*dy; l > 0 {
					p = min(max((px*dx+py*dy)/l, 0), 1)
				}
				if d := math.Hypot(px-p*dx, py-p*dy); d <= r {
					f(i, d, p)
				}
			}
		}
	}
}

func footAllowed(t map[string]string) bool {
	switch t["foot"] {
	case "no", "private", "use_sidepath":
		return false
	case "":
		return t["access"] != "private" && t["access"] != "no"
	}
	return true
}

var plainName = regexp.MustCompile(`(?i)^(öffentlicher |gratis |kostenloser |gebührenpflichtiger |free |public )?(parkplatz|parkplätze|parkfläche|wanderparkplatz|besucherparkplatz|gästeparkplatz|parking|parcheggio|parkirišče|parcheggi|parkhaus|car park|parc|p|pp)?( ?(p|nr\.?|no\.?)? ?[0-9]{0,3}[a-z]?)?$`)

func findTrailheads(g *graph, dir string) []*trailhead {
	parks := loadPois(dir+"/parkings.ndjson", func(p *poi) bool {
		switch p.T["access"] {
		case "private", "customers", "permit", "no", "residents", "employees":
			return false
		}
		switch p.T["parking"] {
		case "underground", "multi-storey", "street_side", "lane", "on_kerb", "half_on_kerb", "rooftop":
			return false
		}
		return g.al.region(p.Lon, p.Lat) >= 0
	})
	sort.Slice(parks, func(i, j int) bool {
		return parks[i].OSM+fmt.Sprint(parks[i].ID) < parks[j].OSM+fmt.Sprint(parks[j].ID)
	})
	lon, lat := make([]float64, len(parks)), make([]float64, len(parks))
	for i, p := range parks {
		lon[i], lat[i] = p.Lon, p.Lat
	}
	s := newSpots(lon, lat)
	fmt.Println("public parking places in the Alps", len(parks))

	near := make([]bool, len(parks))
	eachLine(dir+"/trails.ndjson", func() (func([]byte), func()) {
		own := make([]bool, len(parks))
		t := map[string]string{}
		var cs []int64
		return func(b []byte) {
				rest := scanTags(b, t)
				if h := t["highway"]; h != "path" && h != "footway" && h != "track" || !footAllowed(t) {
					return
				}
				i := bytes.Index(rest, []byte(`"c":[`))
				if i < 0 {
					return
				}
				cs = scanInts(rest[i:], `"c":[`, cs)
				for i := 2; i+1 < len(cs); i += 2 {
					s.each(float64(cs[i-2])/1e7, float64(cs[i-1])/1e7, float64(cs[i])/1e7, float64(cs[i+1])/1e7, 300, func(i int32, _, _ float64) { own[i] = true })
				}
			}, func() {
				for i, v := range own {
					near[i] = near[i] || v
				}
			}
	})

	type hit struct {
		d, part float64
		edge    int32
		seg     int32
	}
	best := make([]hit, len(parks))
	rest := make([]bool, len(parks)) // next to a motorway
	for i := range best {
		best[i].d = 1e9
	}
	var mu sync.Mutex
	parallel(len(g.edges), func(lo, hi int) {
		own := slices.Clone(best)
		for ei := lo; ei < hi; ei++ {
			e := &g.edges[ei]
			if e.a < 0 || e.class == ferry {
				continue
			}
			w := &g.ways[e.way]
			for k := e.i + 1; k <= e.j; k++ {
				s.each(deg(w.c[2*k-2]), deg(w.c[2*k-1]), deg(w.c[2*k]), deg(w.c[2*k+1]), 400, func(i int32, d, p float64) {
					if e.class == motorway && d < 80 {
						mu.Lock()
						rest[i] = true
						mu.Unlock()
					}
					if !e.fixed && d < own[i].d-1e-6 {
						own[i] = hit{d, p, int32(ei), k}
					}
				})
			}
		}
		mu.Lock()
		for i, h := range own {
			if h.d < best[i].d-1e-6 || math.Abs(h.d-best[i].d) < 1e-6 && h.edge < best[i].edge {
				best[i] = h
			}
		}
		mu.Unlock()
	})

	var all []*trailhead
	for i, p := range parks {
		if !near[i] || rest[i] || best[i].d > 400 {
			continue
		}
		h := best[i]
		e := &g.edges[h.edge]
		w := &g.ways[e.way]
		t := &trailhead{Lon: p.Lon, Lat: p.Lat, Name: strings.TrimSpace(p.T["name"]), Fee: p.T["fee"], OSM: p.OSM + strconv.FormatInt(p.ID, 10), edge: h.edge, road: w.name}
		if plainName.MatchString(t.Name) {
			t.Name = ""
		}
		t.named = t.Name != ""
		t.Capacity, _ = strconv.Atoi(p.T["capacity"])
		x1, y1, x2, y2 := deg(w.c[2*h.seg-2]), deg(w.c[2*h.seg-1]), deg(w.c[2*h.seg]), deg(w.c[2*h.seg+1])
		t.RoadLon, t.RoadLat = round5(x1+h.part*(x2-x1)), round5(y1+h.part*(y2-y1))
		for k := e.i + 1; k < h.seg; k++ {
			t.at += metres(deg(w.c[2*k-2]), deg(w.c[2*k-1]), deg(w.c[2*k]), deg(w.c[2*k+1]))
		}
		t.at += metres(x1, y1, t.RoadLon, t.RoadLat)
		t.score = math.Min(p.Area/25, 200) + math.Min(float64(t.Capacity), 200)
		if t.named {
			t.score += 100
		}
		if p.T["hiking"] == "yes" {
			t.score += 200
		}
		all = append(all, t)
	}
	fmt.Println("with a trail and a road", len(all))

	// One per 120 m, the largest first
	sort.SliceStable(all, func(i, j int) bool { return all[i].score > all[j].score })
	cell := newGrid(0.004)
	taken := map[int][]*trailhead{}
	var out []*trailhead
	for _, t := range all {
		c := cell.at(t.Lon, t.Lat)
		free := true
		for _, d := range []int{0, 1, -1, cell.w, -cell.w, cell.w + 1, cell.w - 1, -cell.w + 1, -cell.w - 1} {
			for _, o := range taken[c+d] {
				if metres(t.Lon, t.Lat, o.Lon, o.Lat) < 120 {
					free = false
				}
			}
		}
		if free {
			taken[c] = append(taken[c], t)
			out = append(out, t)
		}
	}
	nameTrailheads(out, dir)
	fmt.Println("trailheads", len(out))
	return out
}

func round5(v float64) float64 { return math.Round(v*1e5) / 1e5 }

// nameTrailheads names a place after the closest hut, bus stop, village or road.
func nameTrailheads(ts []*trailhead, dir string) {
	type label struct {
		name     string
		lon, lat float64
		r        float64 // metres within which it is a good name
	}
	var labels []label
	add := func(file string, r func(*poi) float64) {
		for _, p := range loadPois(dir+"/"+file, func(p *poi) bool { return p.T["name"] != "" && r(p) > 0 }) {
			n := p.T["name:de"]
			if n == "" || p.T["name"] == "" {
				n = p.T["name"]
			}
			labels = append(labels, label{n, p.Lon, p.Lat, r(&p)})
		}
	}
	add("huts.ndjson", func(p *poi) float64 {
		if p.T["tourism"] != "alpine_hut" {
			return 0
		}
		return 500
	})
	add("stops.ndjson", func(p *poi) float64 {
		if p.T["highway"] == "bus_stop" || p.T["aerialway"] == "station" {
			return 250
		}
		return 0
	})
	add("places.ndjson", func(p *poi) float64 {
		if p.T["place"] == "city" || p.T["place"] == "town" {
			return 3000
		}
		return 1500
	})
	sort.Slice(labels, func(i, j int) bool {
		a, b := labels[i], labels[j]
		return a.name < b.name || a.name == b.name && (a.lon < b.lon || a.lon == b.lon && a.lat < b.lat)
	})
	g := newGrid(0.05)
	cells := map[int][]int{}
	for i, l := range labels {
		c := g.at(l.lon, l.lat)
		cells[c] = append(cells[c], i)
	}
	var wg sync.WaitGroup
	for k := range runtime.NumCPU() {
		wg.Go(func() {
			for i := k; i < len(ts); i += runtime.NumCPU() {
				t := ts[i]
				if t.named {
					continue
				}
				good, far := "", ""
				gd, fd := 1.0, 6000.0
				c := g.at(t.Lon, t.Lat)
				for dy := -1; dy <= 1; dy++ {
					for dx := -2; dx <= 2; dx++ {
						for _, j := range cells[c+dy*g.w+dx] {
							l := labels[j]
							d := metres(t.Lon, t.Lat, l.lon, l.lat)
							if d/l.r < gd {
								gd, good = d/l.r, l.name
							}
							if l.r >= 1500 && d < fd {
								fd, far = d, l.name
							}
						}
					}
				}
				switch {
				case good != "":
					t.Name = good
				case t.road != "":
					t.Name = t.road
				case far != "":
					t.Name = far
				default:
					t.Name = "Parking"
				}
			}
		})
	}
	wg.Wait()
}

func writeTrailheads(ts []*trailhead, path string) {
	f, err := os.Create(path + ".tmp")
	check(err)
	w := bufio.NewWriter(f)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	for _, t := range ts {
		check(enc.Encode(t))
	}
	check(w.Flush())
	check(f.Close())
	check(os.Rename(path+".tmp", path))
}
