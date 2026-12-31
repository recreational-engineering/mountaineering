package main

import (
	"math"
	"slices"
)

const mPerDeg7 = 111320.0 / 1e7

func cosLat(lat int32) float64 { return math.Cos(float64(lat) / 1e7 * math.Pi / 180) }

func (n *network) dist(a, b int32) float64 {
	return math.Hypot(float64(n.lon[a]-n.lon[b])*cosLat(n.lat[a]), float64(n.lat[a]-n.lat[b])) * mPerDeg7
}

func (n *network) addNode(lon, lat int32) int32 {
	n.lon, n.lat = append(n.lon, lon), append(n.lat, lat)
	return int32(len(n.lon) - 1)
}

// Grid of about 100 m. Only the cells near a query hold segments.
const gridDeg7 = 10000

type segRef struct{ way, seg int32 }

type segIndex struct {
	n          *network
	x0, y0     int32
	cols, rows int32
	slot       []int32 // 0: not asked for
	cells      [][]segRef
}

func newSegIndex(n *network) *segIndex {
	s := &segIndex{n: n, x0: int32(regW * 1e7), y0: int32(regS * 1e7)}
	s.cols, s.rows = int32(regCols*cellDeg*1e7/gridDeg7), int32(regRows*cellDeg*1e7/gridDeg7)
	s.slot = make([]int32, int(s.cols)*int(s.rows))
	s.cells = make([][]segRef, 1)
	return s
}

func (s *segIndex) span(lon0, lat0, lon1, lat1 int32, fn func(cell int)) {
	x0, x1 := (min(lon0, lon1)-s.x0)/gridDeg7, (max(lon0, lon1)-s.x0)/gridDeg7
	y0, y1 := (min(lat0, lat1)-s.y0)/gridDeg7, (max(lat0, lat1)-s.y0)/gridDeg7
	for y := max(0, y0); y <= min(s.rows-1, y1); y++ {
		for x := max(0, x0); x <= min(s.cols-1, x1); x++ {
			fn(int(y)*int(s.cols) + int(x))
		}
	}
}

func (s *segIndex) around(lon, lat int32, radius float64, fn func(cell int)) {
	dy := int32(radius / mPerDeg7)
	dx := int32(radius / mPerDeg7 / cosLat(lat))
	s.span(lon-dx, lat-dy, lon+dx, lat+dy, fn)
}

func (s *segIndex) mark(cell int) {
	if s.slot[cell] == 0 {
		s.slot[cell] = int32(len(s.cells))
		s.cells = append(s.cells, nil)
	}
}

func (s *segIndex) fill() {
	for w, way := range s.n.ways {
		for i := 1; i < len(way.nodes); i++ {
			a, b := way.nodes[i-1], way.nodes[i]
			s.span(s.n.lon[a], s.n.lat[a], s.n.lon[b], s.n.lat[b], func(cell int) {
				if k := s.slot[cell]; k != 0 {
					s.cells[k] = append(s.cells[k], segRef{int32(w), int32(i - 1)})
				}
			})
		}
	}
}

type hit struct {
	segRef
	t, dist float64
}

// nearest finds the closest segment of a way that passes the filter.
func (s *segIndex) nearest(lon, lat int32, radius float64, ok func(way int32) bool) (hit, bool) {
	best := hit{dist: radius}
	found := false
	kx := cosLat(lat) * mPerDeg7
	s.around(lon, lat, radius, func(cell int) {
		for _, r := range s.cells[s.slot[cell]] {
			nodes := s.n.ways[r.way].nodes
			a, b := nodes[r.seg], nodes[r.seg+1]
			ax, ay := float64(s.n.lon[a]-lon)*kx, float64(s.n.lat[a]-lat)*mPerDeg7
			bx, by := float64(s.n.lon[b]-s.n.lon[a])*kx, float64(s.n.lat[b]-s.n.lat[a])*mPerDeg7
			t := 0.0
			if l := bx*bx + by*by; l > 0 {
				t = min(1, max(0, -(ax*bx+ay*by)/l))
			}
			if d := math.Hypot(ax+t*bx, ay+t*by); d < best.dist && ok(r.way) {
				best, found = hit{r, t, d}, true
			}
		}
	})
	return best, found
}

type insertion struct {
	segRef
	t    float64
	node int32
}

// joiner adds shared nodes to ways that meet on the ground but not in the data.
type joiner struct {
	n     *network
	adds  []insertion
	extra []way
	split map[segRef][]insertion
}

// nodeAt gives a node of the way at the hit: a close one that exists, or else a new one.
func (j *joiner) nodeAt(h hit) (node int32, isNew bool) {
	nodes := j.n.ways[h.way].nodes
	a, b := nodes[h.seg], nodes[h.seg+1]
	l := j.n.dist(a, b)
	if h.t*l < 3 {
		return a, false
	}
	if (1-h.t)*l < 3 {
		return b, false
	}
	for _, i := range j.split[h.segRef] {
		if math.Abs(i.t-h.t)*l < 3 {
			return i.node, false
		}
	}
	lerp := func(p, q int32) int32 { return p + int32(math.Round(h.t*float64(q-p))) }
	node = j.n.addNode(lerp(j.n.lon[a], j.n.lon[b]), lerp(j.n.lat[a], j.n.lat[b]))
	j.insert(h, node)
	return node, true
}

func (j *joiner) insert(h hit, node int32) {
	i := insertion{h.segRef, h.t, node}
	j.adds = append(j.adds, i)
	j.split[h.segRef] = append(j.split[h.segRef], i)
}

func (j *joiner) link(a, b int32, at attr) {
	if a != b {
		j.extra = append(j.extra, way{nodes: []int32{a, b}, attr: at})
	}
}

func (j *joiner) apply() {
	slices.SortFunc(j.adds, func(a, b insertion) int {
		if a.way != b.way {
			return int(a.way - b.way)
		}
		if a.seg != b.seg {
			return int(a.seg - b.seg)
		}
		return cmpFloat(a.t, b.t)
	})
	for from := 0; from < len(j.adds); {
		to := from
		for to < len(j.adds) && j.adds[to].way == j.adds[from].way {
			to++
		}
		w := &j.n.ways[j.adds[from].way]
		nodes := make([]int32, 0, len(w.nodes)+to-from)
		k := from
		for i, id := range w.nodes {
			nodes = append(nodes, id)
			for ; k < to && int(j.adds[k].seg) == i; k++ {
				nodes = append(nodes, j.adds[k].node)
			}
		}
		w.nodes = nodes
		from = to
	}
	j.n.ways = append(j.n.ways, j.extra...)
	logf("joined: %d nodes added to ways, %d links", len(j.adds), len(j.extra))
	j.adds, j.extra, j.split = nil, nil, map[segRef][]insertion{}
}

func newJoiner(n *network) *joiner { return &joiner{n: n, split: map[segRef][]insertion{}} }

const (
	skiGapM  = 40
	pathGapM = 15
)

// joinGaps connects loose line ends and ski lines that cross other ways.
func (n *network) joinGaps() {
	uses := n.uses()
	isSki := func(w int32) bool { return n.ways[w].attr.kind() == kSkitour || n.ways[w].attr.kind() == kPiste }
	type end struct{ way, node int32 }
	var ends []end
	idx := newSegIndex(n)
	for i, w := range n.ways {
		if isSki(int32(i)) {
			for k := 1; k < len(w.nodes); k++ {
				a, b := w.nodes[k-1], w.nodes[k]
				idx.span(n.lon[a], n.lat[a], n.lon[b], n.lat[b], idx.mark)
			}
		}
		if k := w.attr.kind(); k == kRoad || k == kBigRoad {
			continue
		}
		for _, node := range []int32{w.nodes[0], w.nodes[len(w.nodes)-1]} {
			if uses[node] == 1 {
				ends = append(ends, end{int32(i), node})
				idx.around(n.lon[node], n.lat[node], skiGapM, idx.mark)
			}
		}
	}
	idx.fill()
	j := newJoiner(n)
	for i := range n.ways {
		w := n.ways[i]
		if !isSki(int32(i)) || w.structure {
			continue
		}
		for k := 0; k+1 < len(w.nodes); k++ {
			a, b := w.nodes[k], w.nodes[k+1]
			idx.span(n.lon[a], n.lat[a], n.lon[b], n.lat[b], func(cell int) {
				for _, r := range idx.cells[idx.slot[cell]] {
					o := &n.ways[r.way]
					if int(r.way) == i || o.structure || isSki(r.way) && int(r.way) < i {
						continue
					}
					c, d := o.nodes[r.seg], o.nodes[r.seg+1]
					if a == c || a == d || b == c || b == d {
						continue
					}
					t, u, ok := n.cross(a, b, c, d)
					if !ok || slices.ContainsFunc(j.split[r], func(x insertion) bool { return math.Abs(x.t-u) < 1e-9 }) {
						continue
					}
					mine := hit{segRef{int32(i), int32(k)}, t, 0}
					p, isNew := j.nodeAt(hit{r, u, 0})
					if isNew {
						j.insert(mine, p)
					} else if q, _ := j.nodeAt(mine); q != p {
						j.link(p, q, w.attr)
					}
				}
			})
		}
	}
	for _, e := range ends {
		gap := float64(pathGapM)
		if isSki(e.way) {
			gap = skiGapM
		}
		own := n.ways[e.way]
		if h, ok := idx.nearest(n.lon[e.node], n.lat[e.node], gap, func(w int32) bool { return w != e.way && !n.ways[w].structure }); ok {
			p, _ := j.nodeAt(h)
			if !slices.Contains(own.nodes, p) {
				j.link(e.node, p, own.attr)
			}
			if isSki(e.way) && isSki(h.way) {
				if h, ok = idx.nearest(n.lon[e.node], n.lat[e.node], gap, func(w int32) bool { return !isSki(w) && !n.ways[w].structure }); ok {
					p, _ = j.nodeAt(h)
					j.link(e.node, p, own.attr)
				}
			}
		}
	}
	j.apply()
}

func (n *network) cross(a, b, c, d int32) (t, u float64, ok bool) {
	x := func(p, q int32) (float64, float64) { return float64(n.lon[q] - n.lon[p]), float64(n.lat[q] - n.lat[p]) }
	rx, ry := x(a, b)
	sx, sy := x(c, d)
	qx, qy := x(a, c)
	den := rx*sy - ry*sx
	if den == 0 {
		return 0, 0, false
	}
	t, u = (qx*sy-qy*sx)/den, (qx*ry-qy*rx)/den
	return t, u, t >= 0 && t <= 1 && u >= 0 && u <= 1
}

// uses counts how often each node is part of a way. A line end counts once, so 1 is a loose end.
func (n *network) uses() []uint8 {
	uses := make([]uint8, len(n.lon))
	for _, w := range n.ways {
		for i, node := range w.nodes {
			add := uint8(2)
			if i == 0 || i == len(w.nodes)-1 {
				add = 1
			}
			uses[node] = min(250, uses[node]+add)
		}
	}
	return uses
}
