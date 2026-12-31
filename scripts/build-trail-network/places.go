package main

import (
	"encoding/json"
	"math"
	"os"
	"slices"
	"strconv"
	"strings"
)

const (
	trailheadM = 150
	goalM      = 150
	minPartKm  = 1.5
)

type trailhead struct {
	Lon, Lat         float64
	RoadLon, RoadLat float64
	Name             string
	Capacity         int
	Fee              string
	node             int32
	point            point
}

func deg7(v float64) int32 { return int32(math.Round(v * 1e7)) }

func loadTrailheads(path string, reg *region) []trailhead {
	var out []trailhead
	data, err := os.ReadFile(path)
	check(err)
	for line := range strings.Lines(string(data)) {
		var t trailhead
		check(json.Unmarshal([]byte(line), &t))
		if reg.has(t.Lon, t.Lat) {
			out = append(out, t)
		}
	}
	return out
}

// Goal kinds, in the order of the names in src/tour/trail-network.ts.
const (
	gPeak = iota
	gHut
	gBivy
	gSaddle
	gLake
)

type goal struct {
	kind     int
	name     string
	alt      string
	lon, lat float64
	ele      float64
	radius   float64
	rank     int
	wikidata bool
	near     []int32 // Nodes next to it, on a trail and on a ski line
	reach    int     // 0 trail, 1 only a ski line, 2 neither
	region   string
}

// germanFirst picks a short name where the map shows several languages in one.
func germanFirst(t tags) string {
	name, de := strings.TrimSpace(t["name"]), t["name:de"]
	if de != "" && (strings.Contains(name, " - ") || strings.Contains(name, "/")) {
		return de
	}
	return name
}

func otherNames(t tags, shown string) string {
	var out []string
	for _, key := range []string{"name:de", "name:it", "name:fr", "name:sl", "alt_name", "alt_name:de"} {
		for v := range strings.SplitSeq(t[key], ";") {
			if v = strings.TrimSpace(v); v != "" && v != shown && !slices.Contains(out, v) {
				out = append(out, v)
			}
		}
	}
	return strings.Join(out, ";")
}

func loadGoals(dir string, reg *region) []goal {
	var out []goal
	add := func(p poi, kind, rank int, radius float64) {
		t := p.T
		g := goal{kind: kind, name: strings.Join(strings.Fields(germanFirst(t)), " "), lon: p.Lon, lat: p.Lat, ele: parseEle(t["ele"]), radius: radius, rank: rank}
		if g.name == "" {
			return
		}
		g.alt = otherNames(t, g.name)
		g.wikidata = t["wikidata"] != ""
		if g.wikidata {
			g.rank += 2
		}
		if t["wikipedia"] != "" {
			g.rank += 3
		}
		if v, _ := strconv.ParseFloat(t["prominence"], 64); v >= 1000 {
			g.rank += 3
		} else if v >= 300 {
			g.rank += 2
		}
		if t["summit:cross"] == "yes" {
			g.rank++
		}
		g.rank = min(g.rank, 15)
		out = append(out, g)
	}
	for _, p := range loadPois(dir+"/peaks.ndjson", reg) {
		if n := p.T["natural"]; n == "peak" || n == "volcano" {
			add(p, gPeak, 2, goalM)
		} else {
			add(p, gSaddle, 1, goalM)
		}
	}
	for _, p := range loadPois(dir+"/huts.ndjson", reg) {
		switch {
		case p.T["tourism"] == "alpine_hut":
			add(p, gHut, 6, goalM)
		case !p.T.has("access", "private", "no"):
			add(p, gBivy, 3, goalM)
		}
	}
	for _, p := range loadPois(dir+"/lakes.ndjson", reg) {
		if p.Area >= 2500 && p.Area < 3e6 && !p.T.has("access", "private", "no") {
			add(p, gLake, 1, goalM+1.5*math.Sqrt(p.Area/math.Pi))
		}
	}
	logf("goals: %d with a name", len(out))
	return out
}

// attach ties trailheads and goals to the network. Trailheads get a node of their own.
func attach(n *network, heads []trailhead, goals []goal) (fixed, goalNodes map[int32]bool) {
	large := n.largeParts(minPartKm)
	kindOf := func(w int32) int { return n.ways[w].attr.kind() }
	onFoot := func(w int32) bool {
		return kindOf(w) != kSkitour && kindOf(w) != kPiste && large(n.ways[w].nodes[0])
	}
	start := func(w int32) bool { return onFoot(w) && kindOf(w) != kFerrata }
	onSki := func(w int32) bool { return n.ways[w].attr.ski() != 0 && large(n.ways[w].nodes[0]) }
	idx := newSegIndex(n)
	for _, h := range heads {
		idx.around(deg7(h.Lon), deg7(h.Lat), trailheadM, idx.mark)
		idx.around(deg7(h.RoadLon), deg7(h.RoadLat), trailheadM, idx.mark)
	}
	for _, g := range goals {
		idx.around(deg7(g.lon), deg7(g.lat), g.radius, idx.mark)
	}
	idx.fill()
	j := newJoiner(n)
	fixed, goalNodes = map[int32]bool{}, map[int32]bool{}
	for i := range heads {
		h := &heads[i]
		h.node = -1
		at, ok := idx.nearest(deg7(h.Lon), deg7(h.Lat), trailheadM, start)
		if !ok {
			at, ok = idx.nearest(deg7(h.RoadLon), deg7(h.RoadLat), trailheadM, start)
		}
		if !ok {
			continue
		}
		h.node, _ = j.nodeAt(at)
		fixed[h.node] = true
		if n.ways[at.way].attr.ski() == 0 {
			if ski, ok := idx.nearest(deg7(h.Lon), deg7(h.Lat), 100, onSki); ok {
				node, _ := j.nodeAt(ski)
				j.link(h.node, node, attr(kSkitour|1<<6))
			}
		}
	}
	for i := range goals {
		g := &goals[i]
		for _, ok := range []func(int32) bool{onFoot, onSki} {
			at, found := idx.nearest(deg7(g.lon), deg7(g.lat), g.radius, ok)
			if !found {
				continue
			}
			nodes := n.ways[at.way].nodes
			node := nodes[at.seg]
			if at.t > 0.5 {
				node = nodes[at.seg+1]
			}
			g.near = append(g.near, node)
			goalNodes[node] = true
			if g.kind == gLake && len(g.near) == 1 {
				// Go to the shore, not to the middle of the water
				g.lon, g.lat = float64(n.lon[node])/1e7, float64(n.lat[node])/1e7
			}
		}
	}
	j.apply()
	return
}

// markReach finds out which goals the finished network still touches.
func markReach(g *graph, goals []goal) {
	has := map[int32]int{}
	for i := range g.edges {
		e := &g.edges[i]
		v := 1
		if k := e.attr.kind(); k == kSkitour || k == kPiste {
			v = 2
		}
		for _, p := range e.pts {
			if g.goal[p] {
				has[p] |= v
			}
		}
	}
	for i := range goals {
		mask := 0
		for _, node := range goals[i].near {
			mask |= has[node]
		}
		goals[i].reach = 2
		if mask&1 != 0 {
			goals[i].reach = 0
		} else if mask != 0 {
			goals[i].reach = 1
		}
	}
}

type valley struct {
	x, y   float64
	name   string
	weight float64
}

// nameRegions gives each goal the village or town that is next to it.
func nameRegions(dir string, reg *region, goals []goal) {
	var all []valley
	cells := map[[2]int][]int{}
	weights := map[string]float64{"city": 0.6, "town": 0.7, "village": 1}
	for _, p := range loadPois(dir+"/places.ndjson", reg) {
		if w := weights[p.T["place"]]; w > 0 && p.T["name"] != "" {
			v := valley{p.Lon * math.Cos(p.Lat*math.Pi/180) * 111.32, p.Lat * 111.32, germanFirst(p.T), w}
			c := [2]int{int(v.x / 10), int(v.y / 10)}
			cells[c] = append(cells[c], len(all))
			all = append(all, v)
		}
	}
	parallel(len(goals), 64, func(i int) {
		x, y := goals[i].lon*math.Cos(goals[i].lat*math.Pi/180)*111.32, goals[i].lat*111.32
		best := 25.0
		for dy := -2; dy <= 2; dy++ {
			for dx := -2; dx <= 2; dx++ {
				for _, k := range cells[[2]int{int(x/10) + dx, int(y/10) + dy}] {
					if d := math.Hypot(all[k].x-x, all[k].y-y) * all[k].weight; d < best {
						best, goals[i].region = d, all[k].name
					}
				}
			}
		}
	})
}
