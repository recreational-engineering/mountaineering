package main

import (
	"cmp"
	"math"
	"slices"
)

type edge struct {
	attr attr
	pts  []int32 // From node to node, both included
	len  float64
}

func (e *edge) a() int32 { return e.pts[0] }
func (e *edge) b() int32 { return e.pts[len(e.pts)-1] }

type sets []int32

func newSets(n int) sets {
	s := make(sets, n)
	for i := range s {
		s[i] = int32(i)
	}
	return s
}

func (s sets) find(i int32) int32 {
	for s[i] != i {
		s[i] = s[s[i]]
		i = s[i]
	}
	return i
}

func (s sets) join(a, b int32) bool {
	a, b = s.find(a), s.find(b)
	s[a] = b
	return a != b
}

type graph struct {
	n     *network
	edges []edge
	fixed map[int32]bool // Trailheads: stay nodes
	goal  map[int32]bool // Next to a goal: their edges are not clutter
}

// largeParts tells for each node whether it hangs together with enough other ways.
func (n *network) largeParts(minKm float64) func(node int32) bool {
	s := newSets(len(n.lon))
	for _, w := range n.ways {
		for i := 1; i < len(w.nodes); i++ {
			s.join(w.nodes[0], w.nodes[i])
		}
	}
	km := make([]float32, len(n.lon))
	for _, w := range n.ways {
		root := s.find(w.nodes[0])
		for i := 1; i < len(w.nodes); i++ {
			km[root] += float32(n.dist(w.nodes[i-1], w.nodes[i]) / 1000)
		}
	}
	return func(node int32) bool { return float64(km[s.find(node)]) >= minKm }
}

// cut splits the ways where they meet.
func (n *network) cut(fixed, goal map[int32]bool) *graph {
	uses := n.uses()
	g := &graph{n: n, fixed: fixed, goal: goal}
	for _, w := range n.ways {
		from := 0
		for i := 1; i < len(w.nodes); i++ {
			if i == len(w.nodes)-1 || uses[w.nodes[i]] != 2 || fixed[w.nodes[i]] {
				g.add(w.attr, w.nodes[from:i+1])
				from = i
			}
		}
	}
	logf("graph: %d edges", len(g.edges))
	return g
}

func (g *graph) add(a attr, pts []int32) {
	e := edge{attr: a, pts: pts}
	for i := 1; i < len(pts); i++ {
		e.len += g.n.dist(pts[i-1], pts[i])
	}
	if e.len > 0 {
		g.edges = append(g.edges, e)
	}
}

func (g *graph) keep(ok func(e *edge) bool) {
	g.edges = slices.DeleteFunc(g.edges, func(e edge) bool { return !ok(&e) })
}

// thinBigRoads keeps main roads only where they are short or the only connection.
func (g *graph) thinBigRoads(shortM float64) {
	s := newSets(len(g.n.lon))
	var big []*edge
	for i := range g.edges {
		if e := &g.edges[i]; e.attr.kind() == kBigRoad && e.len > shortM {
			big = append(big, e)
		} else {
			s.join(e.a(), e.b())
		}
	}
	slices.SortStableFunc(big, func(a, b *edge) int { return cmp.Compare(a.len, b.len) })
	for _, e := range big {
		if !s.join(e.a(), e.b()) {
			e.len = 0
		}
	}
	g.keep(func(e *edge) bool { return e.len > 0 })
}

// dropIslands removes parts that no trailhead reaches or that are tiny.
func (g *graph) dropIslands(minM float64) {
	s := newSets(len(g.n.lon))
	for i := range g.edges {
		s.join(g.edges[i].a(), g.edges[i].b())
	}
	length, start := map[int32]float64{}, map[int32]bool{}
	for i := range g.edges {
		length[s.find(g.edges[i].a())] += g.edges[i].len
	}
	for node := range g.fixed {
		start[s.find(node)] = true
	}
	g.keep(func(e *edge) bool { r := s.find(e.a()); return start[r] && length[r] >= minM })
}

type incidence struct{ edge, next int32 }

// links lists the edges at each node: first[node] leads through next.
func (g *graph) links() (first map[int32]int32, all []incidence, degree map[int32]int) {
	first, degree = make(map[int32]int32, len(g.edges)), make(map[int32]int, len(g.edges))
	all = make([]incidence, 1, 2*len(g.edges)+1)
	for i := range g.edges {
		for _, node := range [2]int32{g.edges[i].a(), g.edges[i].b()} {
			all = append(all, incidence{int32(i), first[node]})
			first[node] = int32(len(all) - 1)
			degree[node]++
		}
	}
	return
}

// prune removes dead ends that lead nowhere, again and again until none is left.
func (g *graph) prune(clutter func(e *edge) bool) {
	first, all, degree := g.links()
	gone := make([]bool, len(g.edges))
	var queue []int32
	for node, d := range degree {
		if d == 1 {
			queue = append(queue, node)
		}
	}
	for len(queue) > 0 {
		node := queue[len(queue)-1]
		queue = queue[:len(queue)-1]
		if degree[node] != 1 || g.fixed[node] || g.goal[node] {
			continue
		}
		for k := first[node]; k != 0; k = all[k].next {
			i := all[k].edge
			e := &g.edges[i]
			if gone[i] || !clutter(e) || slices.ContainsFunc(e.pts[1:len(e.pts)-1], func(p int32) bool { return g.goal[p] }) {
				continue
			}
			gone[i] = true
			other := e.a() ^ e.b() ^ node
			degree[node]--
			if degree[other]--; degree[other] == 1 {
				queue = append(queue, other)
			}
		}
	}
	i := -1
	g.keep(func(*edge) bool { i++; return !gone[i] })
}

// contract merges edges with the same attributes that meet at a node with no other edge.
func (g *graph) contract() {
	first, all, degree := g.links()
	other := func(node, not int32) (int32, bool) {
		if degree[node] != 2 || g.fixed[node] {
			return 0, false
		}
		k := first[node]
		i, j := all[k].edge, all[all[k].next].edge
		if i == j || g.edges[i].attr != g.edges[j].attr {
			return 0, false
		}
		return i ^ j ^ not, true
	}
	used := make([]bool, len(g.edges))
	var out []edge
	for i := range g.edges {
		if used[i] {
			continue
		}
		used[i] = true
		chain := []int32{int32(i)}
		head, tail := g.edges[i].a(), g.edges[i].b()
		grow := func(at int32) int32 {
			for {
				next, ok := other(at, chain[len(chain)-1])
				if !ok || used[next] {
					return at
				}
				used[next] = true
				chain = append(chain, next)
				at ^= g.edges[next].a() ^ g.edges[next].b()
			}
		}
		start := grow(tail)
		slices.Reverse(chain)
		grow(head)
		if len(chain) == 1 {
			out = append(out, g.edges[i])
			continue
		}
		out = append(out, g.concat(chain, start))
	}
	g.edges = out
}

func (g *graph) concat(chain []int32, start int32) edge {
	e := edge{attr: g.edges[chain[0]].attr, pts: []int32{start}}
	for _, i := range chain {
		next := g.edges[i]
		e.len += next.len
		pts := next.pts
		if at := e.pts[len(e.pts)-1]; pts[0] != at {
			pts = reversed(pts)
		}
		e.pts = append(e.pts, pts[1:]...)
	}
	return e
}

func reversed(p []int32) []int32 {
	p = slices.Clone(p)
	slices.Reverse(p)
	return p
}

func (g *graph) report(title string) {
	km := make([]float64, 8)
	pts := 0
	for i := range g.edges {
		km[g.edges[i].attr.kind()] += g.edges[i].len / 1000
		pts += len(g.edges[i].pts)
	}
	logf("%s: %d edges, %d points, km path %.0f track %.0f road %.0f ferrata %.0f skitour %.0f piste %.0f main road %.0f",
		title, len(g.edges), pts, km[0], km[1], km[2], km[3], km[4], km[5], km[6])
}

// point is a place in whole map units (z24 pixels), with its height in metres.
type point struct {
	x, y int32
	ele  float64
}

const worldUnits = 1 << 24

func (n *network) world(node int32) (float64, float64) {
	return lngLatToWorld(float64(n.lon[node])/1e7, float64(n.lat[node])/1e7)
}

const (
	sampleM     = 20.0
	smoothM     = 50.0
	heightTolM  = 6.0
	pathTolM    = 6.0
	roadTolM    = 12.0
	glacierMinM = 150.0
)

type sample struct{ x, y, at, ele float64 }

// shape gives the simplified line of an edge with smoothed heights.
func (g *graph) shape(e *edge, d *dem, structures map[[2]int32]bool) []point {
	// Heights along the line, smoothed so that the grid's steps are not climbed
	var s []sample
	px, py := g.n.world(e.pts[0])
	scale := worldM(py)
	s = append(s, sample{px, py, 0, d.at(px, py)})
	for i := 1; i < len(e.pts); i++ {
		x, y := g.n.world(e.pts[i])
		from := s[len(s)-1]
		l := math.Hypot(x-px, y-py) * scale
		steps := max(1, math.Ceil(l/sampleM))
		end := d.at(x, y)
		flat := structures[[2]int32{min(e.pts[i-1], e.pts[i]), max(e.pts[i-1], e.pts[i])}]
		for k := 1.0; k <= steps; k++ {
			f := k / steps
			q := sample{px + (x-px)*f, py + (y-py)*f, from.at + l*f, 0}
			if flat || k == steps {
				q.ele = from.ele + (end-from.ele)*f
			} else {
				q.ele = d.at(q.x, q.y)
			}
			s = append(s, q)
		}
		px, py = x, y
	}
	total := s[len(s)-1].at
	raw := make([]float64, len(s))
	for i := range s {
		raw[i] = s[i].ele
	}
	lo, hi, sum := 0, 0, 0.0
	for i := range s {
		half := min(smoothM, s[i].at, total-s[i].at) + 1e-6
		lo, hi, sum = i, i, raw[i]
		for lo > 0 && s[lo-1].at >= s[i].at-half {
			lo--
			sum += raw[lo]
		}
		for hi+1 < len(s) && s[hi+1].at <= s[i].at+half {
			hi++
			sum += raw[hi]
		}
		s[i].ele = sum / float64(hi-lo+1)
	}
	tol := pathTolM
	if k := e.attr.kind(); k == kTrack || k == kRoad || k == kBigRoad || k == kPiste {
		tol = roadTolM
	}
	keep := make([]bool, len(s))
	keep[0], keep[len(s)-1] = true, true
	simplify(s, 0, len(s)-1, tol, scale, keep)
	var out []point
	for i, k := range keep {
		if !k {
			continue
		}
		p := point{int32(math.Round(s[i].x * worldUnits)), int32(math.Round(s[i].y * worldUnits)), s[i].ele}
		if m := len(out); m == 0 || out[m-1].x != p.x || out[m-1].y != p.y {
			out = append(out, p)
		}
	}
	return out
}

func simplify(s []sample, from, to int, tol, scale float64, keep []bool) {
	if to-from < 2 {
		return
	}
	a, b := s[from], s[to]
	dx, dy := (b.x-a.x)*scale, (b.y-a.y)*scale
	l2 := dx*dx + dy*dy
	worst, at := 1.0, -1
	for i := from + 1; i < to; i++ {
		px, py := (s[i].x-a.x)*scale, (s[i].y-a.y)*scale
		t := 0.0
		if l2 > 0 {
			t = min(1, max(0, (px*dx+py*dy)/l2))
		}
		off := math.Hypot(px-t*dx, py-t*dy) / tol
		f := (s[i].at - a.at) / (b.at - a.at)
		off = max(off, math.Abs(s[i].ele-a.ele-(b.ele-a.ele)*f)/heightTolM)
		if off > worst {
			worst, at = off, i
		}
	}
	if at < 0 {
		return
	}
	keep[at] = true
	simplify(s, from, at, tol, scale, keep)
	simplify(s, at, to, tol, scale, keep)
}
