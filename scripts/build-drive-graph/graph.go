package main

import (
	"container/heap"
	"math"
	"runtime"
	"slices"
	"sync"
)

const none = float32(-1)

type edge struct {
	a, b   int32
	f, r   float32 // seconds from a to b and back, none = not allowed
	length float32
	way    int32 // or -1 once edges of different roads are joined
	i, j   int32 // points of the way
	season int16
	class  uint8
	fixed  bool // no point of it may be used to get on or off the road
}

type graph struct {
	lon, lat []float64
	ways     []way
	edges    []edge
	adj      [][]int32 // edges per node
	al       *alps
	built    []float32
}

func parallel(n int, f func(lo, hi int)) {
	var wg sync.WaitGroup
	c := runtime.NumCPU()
	for k := range c {
		wg.Go(func() { f(n*k/c, n*(k+1)/c) })
	}
	wg.Wait()
}

func (g *graph) dense(lon, lat float64) bool {
	s := float32(0)
	for _, dx := range []float64{-1, 0, 1} {
		for _, dy := range []float64{-1, 0, 1} {
			s += g.built[builtGrid.at(lon+dx*builtGrid.cell, lat+dy*builtGrid.cell)]
		}
	}
	return s > builtUp
}

// buildGraph splits all ways at junctions.
func buildGraph(ways []way, built []float32, al *alps) *graph {
	g := &graph{ways: ways, al: al, built: built}
	var all []int64
	for i := range ways {
		n := ways[i].nodes
		all = append(all, n...)
		all = append(all, n[0], n[len(n)-1]) // ends always count twice
	}
	slices.Sort(all)
	index := map[int64]int32{}
	for i := 1; i < len(all); i++ {
		if all[i] == all[i-1] {
			if _, ok := index[all[i]]; !ok {
				index[all[i]] = int32(len(index))
			}
		}
	}
	all = nil
	g.lon, g.lat = make([]float64, len(index)), make([]float64, len(index))
	top := make([]uint8, len(index)) // highest class at a node
	for i := range top {
		top[i] = 99
	}
	mains := make([]uint8, len(index))
	rail := make([]bool, len(index)) // a ferry or train stops here
	for wi := range ways {
		w := &ways[wi]
		start := 0
		for i, n := range w.nodes {
			k, ok := index[n]
			if !ok {
				continue
			}
			g.lon[k], g.lat[k] = deg(w.c[2*i]), deg(w.c[2*i+1])
			if w.class == ferry {
				rail[k] = true
			} else {
				top[k] = min(top[k], w.class)
				if isMain(w.class) {
					mains[k] += 2
					if i == 0 || i == len(w.nodes)-1 {
						mains[k]--
					}
				}
			}
			if i == 0 {
				continue
			}
			g.edges = append(g.edges, edge{a: index[w.nodes[start]], b: k, way: int32(wi), i: int32(start), j: int32(i),
				class: w.class, season: w.season, fixed: w.tunnel || w.class == motorway || w.class == motorwayLink || w.class == ferry})
			start = i
		}
	}
	parallel(len(g.edges), func(lo, hi int) {
		var s segTimes
		for i := lo; i < hi; i++ {
			e := &g.edges[i]
			w := &ways[e.way]
			s.fill(g, e)
			n := len(s.f) - 1
			e.length, e.f, e.r = float32(s.at[n]), float32(s.f[n]), float32(s.r[n])
			if w.class == ferry {
				// The whole duration belongs to the way, the edge gets its part of it
				full := 0.0
				for k := 1; k < len(w.nodes); k++ {
					full += metres(deg(w.c[2*k-2]), deg(w.c[2*k-1]), deg(w.c[2*k]), deg(w.c[2*k+1]))
				}
				sec := full / 1000 / 15 * 3600
				if w.minutes > 0 {
					sec = float64(w.minutes) * 60
				}
				t := float32(sec * float64(e.length) / math.Max(full, 1))
				e.f, e.r = t, t
				// 15 minutes of waiting, half of it at either end
				for _, k := range []int32{e.a, e.b} {
					if rail[k] && top[k] != 99 {
						e.f += 450
						e.r += 450
					}
				}
			} else if w.class != motorway && w.class != motorwayLink {
				pen := func(k int32) (in, out float32) {
					if top[k] < w.class && top[k] != motorwayLink {
						return enterMain, leaveMain
					}
					if isMain(w.class) && mains[k] > 2 {
						return crossing / 2, crossing / 2
					}
					return 0, 0
				}
				ia, oa := pen(e.a)
				ib, ob := pen(e.b)
				e.f += oa + ib
				e.r += ob + ia
			}
			if !w.forward {
				e.f = none
			}
			if !w.backward {
				e.r = none
			}
			if w.noWinter && e.season == 0 && al.region(g.lon[e.a], g.lat[e.a]) >= 0 {
				e.season = -1
			}
		}
	})
	id := seasonID(season{"", "12-01", "03-31"})
	for i := range g.edges {
		if g.edges[i].season == -1 {
			g.edges[i].season = id
		}
	}
	g.link()
	return g
}

// segTimes holds the running distance and time at every point of an edge.
type segTimes struct{ x, y, at, cap, f, r []float64 }

func (s *segTimes) fill(g *graph, e *edge) {
	w := &g.ways[e.way]
	s.x, s.y, s.at, s.f, s.r = s.x[:0], s.y[:0], s.at[:0], append(s.f[:0], 0), append(s.r[:0], 0)
	// The curve needs the points around the edge too
	kx := 111320 * math.Cos(g.lat[e.a]*math.Pi/180)
	d := 0.0
	n := len(w.nodes)
	lo, hi := max(0, int(e.i)-3), min(n-1, int(e.j)+3)
	for k := lo; k <= hi; k++ {
		s.x = append(s.x, deg(w.c[2*k])*kx)
		s.y = append(s.y, deg(w.c[2*k+1])*111200)
		if m := len(s.x) - 1; m > 0 {
			d += math.Hypot(s.x[m]-s.x[m-1], s.y[m]-s.y[m-1])
		}
		s.at = append(s.at, d)
	}
	s.cap = curveSpeed(s.x, s.y, s.at, s.cap)
	c := g.al.countryAt(g.lon[e.a], g.lat[e.a])
	dense := (w.limitF == 0 || w.limitB == 0) && isMain(w.class) && g.dense((g.lon[e.a]+g.lon[e.b])/2, (g.lat[e.a]+g.lat[e.b])/2)
	vf, vb := w.speed(w.limitF, c, dense), w.speed(w.limitB, c, dense)
	base := int(e.i) - lo
	for k := base + 1; k <= int(e.j)-lo; k++ {
		l := s.at[k] - s.at[k-1]
		t := func(v float64) float64 {
			return l / 2 * 3.6 * (1/math.Min(v, s.cap[k-1]) + 1/math.Min(v, s.cap[k]))
		}
		s.f = append(s.f, s.f[len(s.f)-1]+t(vf))
		s.r = append(s.r, s.r[len(s.r)-1]+t(vb))
	}
	o := s.at[base]
	s.at = s.at[base : int(e.j)-lo+1]
	for k := range s.at {
		s.at[k] -= o
	}
}

// link rebuilds the edge lists of the nodes. Edges with a = b = -1 are gone.
func (g *graph) link() {
	deg := make([]int32, len(g.lon))
	total := 0
	for i := range g.edges {
		if e := &g.edges[i]; e.a >= 0 {
			deg[e.a]++
			deg[e.b]++
			total += 2
		}
	}
	buf := make([]int32, 0, total)
	g.adj = make([][]int32, len(g.lon))
	at := 0
	for i, d := range deg {
		g.adj[i] = buf[at : at : at+int(d)]
		at += int(d)
	}
	for i := range g.edges {
		if e := &g.edges[i]; e.a >= 0 {
			g.adj[e.a] = append(g.adj[e.a], int32(i))
			g.adj[e.b] = append(g.adj[e.b], int32(i))
		}
	}
}

func (g *graph) drop(i int32) { g.edges[i].a, g.edges[i].b = -1, -1 }

// compact removes dropped edges and unused nodes. It returns the new number of each old node.
func (g *graph) compact() []int32 {
	to := make([]int32, len(g.lon))
	for i := range to {
		to[i] = -1
	}
	n := int32(0)
	out := g.edges[:0]
	for _, e := range g.edges {
		if e.a < 0 {
			continue
		}
		out = append(out, e)
		to[e.a], to[e.b] = 0, 0
	}
	g.edges = out
	for i := range to {
		if to[i] == 0 {
			to[i] = n
			g.lon[n], g.lat[n] = g.lon[i], g.lat[i]
			n++
		}
	}
	g.lon, g.lat = g.lon[:n], g.lat[:n]
	for i := range g.edges {
		e := &g.edges[i]
		e.a, e.b = to[e.a], to[e.b]
	}
	g.link()
	return to
}

// step returns the node and time at the other end of an edge.
func (e *edge) step(from int32) (int32, float32) {
	if e.a == from {
		return e.b, e.f
	}
	return e.a, e.r
}

// reach marks the nodes that can be reached from one node, or from which it can be reached.
func (g *graph) reach(from int32, reverse bool, use func(int32) bool) []bool {
	seen := make([]bool, len(g.lon))
	seen[from] = true
	stack := []int32{from}
	for len(stack) > 0 {
		n := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		for _, i := range g.adj[n] {
			e := &g.edges[i]
			m, t := e.step(n)
			if reverse {
				_, t = e.step(m)
			}
			if t >= 0 && !seen[m] && use(i) {
				seen[m] = true
				stack = append(stack, m)
			}
		}
	}
	return seen
}

func (g *graph) nearest(lon, lat float64) int32 {
	best, bd := int32(0), math.Inf(1)
	for i := range g.lon {
		if d := metres(lon, lat, g.lon[i], g.lat[i]); d < bd && len(g.adj[i]) > 0 {
			best, bd = int32(i), d
		}
	}
	return best
}

// connected marks the nodes with a way there and back from Munich over some of the roads.
func (g *graph) connected(use func(int32) bool) []bool {
	var home int32 = -1
	bd := 1e9
	for _, e := range g.edges {
		if e.a >= 0 && e.class == primary && e.r >= 0 {
			if d := metres(11.5755, 48.1374, g.lon[e.a], g.lat[e.a]); d < bd {
				home, bd = e.a, d
			}
		}
	}
	out, back := g.reach(home, false, use), g.reach(home, true, use)
	for i := range out {
		out[i] = out[i] && back[i]
	}
	return out
}

// keepConnected drops all roads that have no way there and back from Munich.
func (g *graph) keepConnected() {
	ok := g.connected(func(int32) bool { return true })
	for i := range g.edges {
		if e := &g.edges[i]; e.a >= 0 && !(ok[e.a] && ok[e.b]) {
			g.drop(int32(i))
		}
	}
	g.link()
}

type item struct {
	t float32
	n int32
}
type queue []item

func (q queue) Len() int           { return len(q) }
func (q queue) Less(i, j int) bool { return q[i].t < q[j].t }
func (q queue) Swap(i, j int)      { q[i], q[j] = q[j], q[i] }
func (q *queue) Push(x any)        { *q = append(*q, x.(item)) }
func (q *queue) Pop() any          { o := *q; x := o[len(o)-1]; *q = o[:len(o)-1]; return x }

// dijkstra returns the time to every node and the edge it was reached by.
func (g *graph) dijkstra(starts []int32, use func(*edge) bool) (dist []float32, via []int32) {
	dist, via = make([]float32, len(g.lon)), make([]int32, len(g.lon))
	for i := range dist {
		dist[i], via[i] = math.MaxFloat32, -1
	}
	var q queue
	for _, s := range starts {
		dist[s] = 0
		q = append(q, item{0, s})
	}
	for len(q) > 0 {
		x := heap.Pop(&q).(item)
		if x.t > dist[x.n] {
			continue
		}
		for _, i := range g.adj[x.n] {
			e := &g.edges[i]
			m, t := e.step(x.n)
			if t < 0 || x.t+t >= dist[m] || !use(e) {
				continue
			}
			dist[m], via[m] = x.t+t, i
			heap.Push(&q, item{x.t + t, m})
		}
	}
	return
}

// slowThroughRoads makes roads for residents and guests only unattractive as a short cut.
func (g *graph) slowThroughRoads() {
	group := make([]int32, len(g.lon))
	for i := range group {
		group[i] = -1
	}
	dest := func(i int32) bool { w := g.edges[i].way; return w >= 0 && g.ways[w].destination }
	for s := range group {
		if group[s] >= 0 || len(g.adj[s]) == 0 {
			continue
		}
		var edges []int32
		stack := []int32{int32(s)}
		group[s] = int32(s)
		doors := 0
		for len(stack) > 0 {
			n := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			open := false
			for _, i := range g.adj[n] {
				if !dest(i) {
					open = true
					continue
				}
				edges = append(edges, i)
				if m, _ := g.edges[i].step(n); group[m] < 0 {
					group[m] = int32(s)
					stack = append(stack, m)
				}
			}
			if open {
				doors++
			}
		}
		if doors < 2 {
			continue
		}
		slices.Sort(edges)
		for _, i := range slices.Compact(edges) {
			e := &g.edges[i]
			if e.f >= 0 {
				e.f *= 2.5
			}
			if e.r >= 0 {
				e.r *= 2.5
			}
		}
	}
}
