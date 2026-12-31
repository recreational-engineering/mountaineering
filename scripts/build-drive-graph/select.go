package main

import (
	"fmt"
	"math"
	"slices"
	"sort"
)

const (
	alpsNodeGap = 700.0  // metres between nodes in the Alps
	farNodeGap  = 3500.0 // and elsewhere
)

func (g *graph) nodeGap(n int32) float64 {
	if g.al.near(g.lon[n], g.lat[n]) {
		return alpsNodeGap
	}
	return farNodeGap
}

type cut struct {
	at   float64
	head *trailhead
}

// splitEdges puts a node at every trailhead and along long edges.
func (g *graph) splitEdges(ts []*trailhead) (keep []bool) {
	cuts := map[int32][]cut{}
	for _, t := range ts {
		cuts[t.edge] = append(cuts[t.edge], cut{t.at, t})
	}
	keep = make([]bool, len(g.lon))
	var s segTimes
	for i, n := int32(0), int32(len(g.edges)); i < n; i++ {
		e := g.edges[i]
		cs := cuts[i]
		if !e.fixed {
			gap := g.nodeGap(e.a)
			if l := float64(e.length); l > gap*1.4 {
				k := math.Ceil(l / gap)
				for j := 1.0; j < k; j++ {
					at := l * j / k
					if !slices.ContainsFunc(cs, func(c cut) bool { return math.Abs(c.at-at) < gap/2 }) {
						cs = append(cs, cut{at, nil})
					}
				}
			}
		}
		if len(cs) == 0 {
			continue
		}
		sort.Slice(cs, func(a, b int) bool { return cs[a].at < cs[b].at })
		s.fill(g, &e)
		w := &g.ways[e.way]
		m := len(s.at) - 1
		from, lastAt, ff, fr := e.a, 0.0, 0.0, 0.0
		add := func(to int32, at, f, r float64) {
			p := e
			p.a, p.b, p.length = from, to, float32(at-lastAt)
			if e.f >= 0 {
				p.f = e.f * float32(f-ff)
			}
			if e.r >= 0 {
				p.r = e.r * float32(r-fr)
			}
			g.edges = append(g.edges, p)
			from, lastAt, ff, fr = to, at, f, r
		}
		for _, c := range cs {
			if c.head != nil && c.at-lastAt < 5 {
				c.head.node = from
				keep[from] = true
				continue
			}
			if c.head != nil && s.at[m]-c.at < 5 {
				c.head.node = e.b
				keep[e.b] = true
				continue
			}
			k := sort.SearchFloat64s(s.at, c.at)
			k = min(max(k, 1), m)
			p := 0.0
			if l := s.at[k] - s.at[k-1]; l > 0 {
				p = min(max((c.at-s.at[k-1])/l, 0), 1)
			}
			q := int(e.i) + k
			x1, y1, x2, y2 := deg(w.c[2*q-2]), deg(w.c[2*q-1]), deg(w.c[2*q]), deg(w.c[2*q+1])
			id := int32(len(g.lon))
			g.lon, g.lat = append(g.lon, x1+p*(x2-x1)), append(g.lat, y1+p*(y2-y1))
			keep = append(keep, c.head != nil)
			if c.head != nil {
				c.head.node = id
			}
			add(id, c.at, (s.f[k-1]+p*(s.f[k]-s.f[k-1]))/s.f[m], (s.r[k-1]+p*(s.r[k]-s.r[k-1]))/s.r[m])
		}
		add(e.b, s.at[m], 1, 1)
		g.drop(i)
	}
	g.link()
	return keep
}

// selectRoads keeps main roads and those minor roads that lead to a trailhead.
func (g *graph) selectRoads(ts []*trailhead) {
	used := make([]bool, len(g.edges))
	for i := range g.edges {
		c := g.edges[i].class
		used[i] = isMain(c) || c == unclassified
	}
	var starts, ends []int32
	for n, ok := range g.connected(func(i int32) bool { return used[i] }) {
		if ok {
			starts = append(starts, int32(n))
		} else if slices.ContainsFunc(g.adj[n], func(i int32) bool { return isMain(g.edges[i].class) }) {
			ends = append(ends, int32(n)) // a main road that is cut off, for example by a building site
		}
	}
	for _, t := range ts {
		ends = append(ends, t.node)
	}
	trace := func() {
		_, via := g.dijkstra(starts, func(*edge) bool { return true })
		for _, n := range ends {
			for via[n] >= 0 {
				i := via[n]
				used[i] = true
				if n == g.edges[i].a {
					n = g.edges[i].b
				} else {
					n = g.edges[i].a
				}
			}
		}
	}
	flip := func() {
		for i := range g.edges {
			g.edges[i].f, g.edges[i].r = g.edges[i].r, g.edges[i].f
		}
	}
	trace()
	flip() // the way back can be another one
	trace()
	flip()
	for i := range g.edges {
		if !used[i] {
			g.drop(int32(i))
		}
	}
	g.link()
}

// contract joins the edges at nodes where nothing branches off.
func (g *graph) contract(keep []bool) {
	replace := func(n, old, new int32) {
		l := g.adj[n]
		for i := range l {
			if l[i] == old {
				l[i] = new
				return
			}
		}
	}
	sum := func(a, b float32) float32 {
		if a < 0 || b < 0 {
			return none
		}
		return a + b
	}
	for n := range g.adj {
		if keep[n] || len(g.adj[n]) != 2 {
			continue
		}
		i, j := g.adj[n][0], g.adj[n][1]
		if i == j {
			continue
		}
		x, y := &g.edges[i], &g.edges[j]
		u, _ := x.step(int32(n))
		v, _ := y.step(int32(n))
		if u == v || u == int32(n) || v == int32(n) || x.season != y.season || x.fixed != y.fixed {
			continue
		}
		if !x.fixed && float64(x.length+y.length) > g.nodeGap(int32(n))*1.4 {
			continue
		}
		_, xu := x.step(u)
		_, xn := x.step(int32(n))
		_, yv := y.step(v)
		_, yn := y.step(int32(n))
		e := edge{a: u, b: v, f: sum(xu, yn), r: sum(yv, xn), length: x.length + y.length, way: -1, season: x.season, class: min(x.class, y.class), fixed: x.fixed}
		g.edges[i] = e
		g.drop(j)
		replace(v, j, i)
		g.adj[n] = nil
		if e.f < 0 && e.r < 0 {
			g.drop(i)
			del := func(k int32) { g.adj[k] = slices.DeleteFunc(g.adj[k], func(q int32) bool { return q == i }) }
			del(u)
			del(v)
		}
	}
	// Of two edges between the same nodes only the faster one counts
	type key struct {
		a, b   int32
		season int16
	}
	seen := map[key]int32{}
	for i := range g.edges {
		e := &g.edges[i]
		if e.a < 0 {
			continue
		}
		if e.a == e.b {
			g.drop(int32(i))
			continue
		}
		if e.a > e.b {
			e.a, e.b, e.f, e.r = e.b, e.a, e.r, e.f
		}
		k := key{e.a, e.b, e.season}
		o, ok := seen[k]
		if !ok {
			seen[k] = int32(i)
			continue
		}
		p := &g.edges[o]
		if p.f < 0 || e.f >= 0 && e.f < p.f {
			p.f = e.f
		}
		if p.r < 0 || e.r >= 0 && e.r < p.r {
			p.r = e.r
		}
		p.fixed = p.fixed && e.fixed
		g.drop(int32(i))
	}
	g.link()
}

// pruneDeadEnds removes roads that end nowhere and hold no trailhead.
func (g *graph) pruneDeadEnds(keep []bool) {
	for again := true; again; {
		again = false
		for n := range g.adj {
			if keep[n] || len(g.adj[n]) != 1 {
				continue
			}
			i := g.adj[n][0]
			e := &g.edges[i]
			limit := float32(3000)
			if g.al.near(g.lon[n], g.lat[n]) {
				limit = 500 // a valley road can matter to its last metre
			}
			if isMain(e.class) && e.length > limit {
				continue
			}
			m, _ := e.step(int32(n))
			g.adj[n] = nil
			g.adj[m] = slices.DeleteFunc(g.adj[m], func(q int32) bool { return q == i })
			g.drop(i)
			again = true
		}
	}
	g.link()
}

// closePasses gives the roads over closed passes their season, down to the first village, station or lift on either side.
func (g *graph) closePasses(passes []pass, dir string) {
	stops := loadPois(dir+"/places.ndjson", func(p *poi) bool { return g.al.near(p.Lon, p.Lat) })
	stops = append(stops, loadPois(dir+"/stops.ndjson", func(p *poi) bool {
		return p.T["aerialway"] == "station" || p.T["railway"] == "station" || p.T["railway"] == "halt"
	})...)
	var lon, lat []float64
	for _, p := range stops {
		lon, lat = append(lon, p.Lon), append(lat, p.Lat)
	}
	s := newSpots(lon, lat)
	for _, p := range passes {
		best, bd := int32(-1), 2000.0
		at := newSpots([]float64{p.Lng}, []float64{p.Lat})
		for i := range g.edges {
			e := &g.edges[i]
			if e.a < 0 || e.fixed || e.class == ferry || math.Abs(g.lat[e.a]-p.Lat) > 0.1 || math.Abs(g.lon[e.a]-p.Lng) > 0.1 {
				continue
			}
			w := &g.ways[e.way]
			extra := 0.0
			if e.class > link {
				extra = 700
			}
			for k := e.i + 1; k <= e.j; k++ {
				at.each(deg(w.c[2*k-2]), deg(w.c[2*k-1]), deg(w.c[2*k]), deg(w.c[2*k+1]), 2000, func(_ int32, d, _ float64) {
					if d+extra < bd {
						best, bd = int32(i), d+extra
					}
				})
			}
		}
		if best < 0 {
			fmt.Println("  no road at", p.Name)
			continue
		}
		id := seasonID(season{p.Name, p.From, p.Until})
		b := g.edges[best]
		w := &g.ways[b.way]
		total := b.length
		done := map[int32]bool{best: true}
		type front struct {
			n int32
			d float32
		}
		todo := []front{{b.a, b.length / 2}, {b.b, b.length / 2}}
		g.edges[best].season = id
		for len(todo) > 0 {
			f := todo[0]
			todo = todo[1:]
			if f.d > 6000 {
				continue
			}
			if f.d > 1200 {
				busy := false
				s.each(g.lon[f.n], g.lat[f.n], g.lon[f.n], g.lat[f.n], 450, func(int32, float64, float64) { busy = true })
				main := 0
				for _, i := range g.adj[f.n] {
					if g.edges[i].class <= tertiary {
						main++
					}
				}
				if busy || main > 2 {
					continue
				}
			}
			for _, i := range g.adj[f.n] {
				e := &g.edges[i]
				if done[i] || e.fixed && !g.ways[e.way].tunnel || e.class > b.class && !(g.ways[e.way].ref == w.ref && w.ref != "") {
					continue
				}
				done[i] = true
				e.season = id
				total += e.length
				m, _ := e.step(f.n)
				todo = append(todo, front{m, f.d + e.length})
			}
		}
		fmt.Printf("  %-45s %6.0f m off, %q %q class %d, %.1f km closed\n", p.Name, bd, w.ref, w.name, w.class, total/1000)
	}
}

// mergeClose turns junctions of a few metres, such as roundabouts, into one node.
func (g *graph) mergeClose(keep []bool) {
	moved := make([]bool, len(g.lon))
	for i := range g.edges {
		e := g.edges[i]
		if e.a < 0 || e.fixed || moved[e.a] || moved[e.b] || keep[e.a] && keep[e.b] {
			continue
		}
		limit := float32(70)
		if g.al.near(g.lon[e.a], g.lat[e.a]) {
			limit = 35
		}
		if e.length > limit {
			continue
		}
		t := max(e.f, e.r) / 4 // most ways through use half of it
		g.drop(int32(i))
		a, b := e.a, e.b
		if keep[b] {
			a, b = b, a
		} else if !keep[a] {
			g.lon[a], g.lat[a] = (g.lon[a]+g.lon[b])/2, (g.lat[a]+g.lat[b])/2
		}
		for _, n := range []int32{a, b} {
			for _, j := range g.adj[n] {
				o := &g.edges[j]
				if o.a < 0 {
					continue
				}
				moved[o.a], moved[o.b] = true, true
				if o.f >= 0 {
					o.f += t
				}
				if o.r >= 0 {
					o.r += t
				}
				o.length += e.length / 2
				if o.a == b {
					o.a = a
				}
				if o.b == b {
					o.b = a
				}
			}
		}
		moved[a], moved[b] = true, true
	}
	g.link()
}
