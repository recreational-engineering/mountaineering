package main

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
)

const (
	tileZ     = 11
	tileUnits = worldUnits >> tileZ // 8192, about 1.6 m each
	eleStep   = 2.0
	version   = 1
)

type column struct{ bytes.Buffer }

func (c *column) uint(v uint64) {
	var b [10]byte
	c.Write(b[:binary.PutUvarint(b[:], v)])
}
func (c *column) int(v int64) {
	var b [10]byte
	c.Write(b[:binary.PutVarint(b[:], v)])
}

func pack(cols ...*column) []byte {
	var out bytes.Buffer
	z, _ := gzip.NewWriterLevel(&out, gzip.BestCompression)
	for _, c := range cols {
		_, err := z.Write(c.Bytes())
		check(err)
	}
	check(z.Close())
	return out.Bytes()
}

type tilePiece struct {
	attr  attr
	ratio int
	pts   []point
}

type tile struct {
	pieces []tilePiece
	heads  []*trailhead
	goals  []*goal
}

// spread splits a line at tile borders. The point on a border is the same in both tiles.
func spread(pts []point, emit func(t [2]int32, pts []point)) {
	all := pts[:1:1]
	for i := 1; i < len(pts); i++ {
		a, b := pts[i-1], pts[i]
		var cuts []float64
		for axis := range 2 {
			p, q := a.x, b.x
			if axis == 1 {
				p, q = a.y, b.y
			}
			for m := (min(p, q)/tileUnits + 1) * tileUnits; m < max(p, q); m += tileUnits {
				cuts = append(cuts, float64(m-p)/float64(q-p))
			}
		}
		slices.Sort(cuts)
		for _, t := range cuts {
			p := point{lerpUnit(a.x, b.x, t), lerpUnit(a.y, b.y, t), a.ele + (b.ele-a.ele)*t}
			if last := all[len(all)-1]; p.x != last.x || p.y != last.y {
				all = append(all, p)
			}
		}
		if last := all[len(all)-1]; b.x != last.x || b.y != last.y {
			all = append(all, b)
		}
	}
	tileOf := func(a, b point) [2]int32 { return [2]int32{(a.x + b.x) / 2 / tileUnits, (a.y + b.y) / 2 / tileUnits} }
	from := 0
	for i := 1; i < len(all); i++ {
		if i+1 == len(all) || tileOf(all[i], all[i+1]) != tileOf(all[i-1], all[i]) {
			emit(tileOf(all[i-1], all[i]), all[from:i+1])
			from = i
		}
	}
}

func lerpUnit(a, b int32, t float64) int32 {
	return int32(math.Round(float64(a) + float64(b-a)*t))
}

func morton(x, y uint32) uint64 {
	part := func(v uint64) uint64 {
		v = (v | v<<16) & 0x0000ffff0000ffff
		v = (v | v<<8) & 0x00ff00ff00ff00ff
		v = (v | v<<4) & 0x0f0f0f0f0f0f0f0f
		v = (v | v<<2) & 0x3333333333333333
		return (v | v<<1) & 0x5555555555555555
	}
	return part(uint64(x)) | part(uint64(y))<<1
}

type pos struct{ x, y int32 }

func (t *tile) encode(tx, ty int32) []byte {
	ox, oy := tx*tileUnits, ty*tileUnits
	ele := map[pos]float64{}
	for _, p := range t.pieces {
		for _, q := range []point{p.pts[0], p.pts[len(p.pts)-1]} {
			ele[pos{q.x, q.y}] = q.ele
		}
	}
	nodes := make([]pos, 0, len(ele))
	for p := range ele {
		nodes = append(nodes, p)
	}
	slices.SortFunc(nodes, func(a, b pos) int {
		return cmp.Compare(morton(uint32(a.x-ox), uint32(a.y-oy)), morton(uint32(b.x-ox), uint32(b.y-oy)))
	})
	number := make(map[pos]int, len(nodes))
	cols := make([]*column, 18)
	for i := range cols {
		cols[i] = &column{}
	}
	head, nx, ny, ne := cols[0], cols[1], cols[2], cols[3]
	prev, prevE := pos{ox, oy}, int64(0)
	step := func(e float64) int64 { return int64(math.Round(e / eleStep)) }
	for i, p := range nodes {
		number[p] = i
		nx.int(int64(p.x - prev.x))
		ny.int(int64(p.y - prev.y))
		ne.int(step(ele[p]) - prevE)
		prev, prevE = p, step(ele[p])
	}
	ends := func(p *tilePiece) (int, int) {
		a, b := p.pts[0], p.pts[len(p.pts)-1]
		return number[pos{a.x, a.y}], number[pos{b.x, b.y}]
	}
	for i := range t.pieces {
		if a, b := ends(&t.pieces[i]); a > b {
			t.pieces[i].pts = slices.Clone(t.pieces[i].pts)
			slices.Reverse(t.pieces[i].pts)
		}
	}
	slices.SortStableFunc(t.pieces, func(p, q tilePiece) int {
		a, b := ends(&p)
		c, d := ends(&q)
		return cmp.Or(a-c, b-d, int(p.attr)-int(q.attr), len(p.pts)-len(q.pts))
	})
	last := 0
	for i := range t.pieces {
		p := &t.pieces[i]
		a, b := ends(p)
		cols[4].uint(uint64(a - last))
		cols[5].uint(uint64(b - a))
		cols[6].uint(uint64(p.attr))
		cols[7].uint(uint64(p.ratio))
		cols[8].uint(uint64(len(p.pts) - 2))
		last = a
		for k := 1; k < len(p.pts)-1; k++ {
			cols[9].int(int64(p.pts[k].x - p.pts[k-1].x))
			cols[10].int(int64(p.pts[k].y - p.pts[k-1].y))
			cols[11].int(step(p.pts[k].ele) - step(p.pts[k-1].ele))
		}
	}
	var names []string
	for _, h := range t.heads {
		x, y := lngLatToWorld(h.Lon, h.Lat)
		n := h.point
		cols[12].uint(uint64(number[pos{n.x, n.y}]))
		cols[13].int(int64(math.Round(x*worldUnits)) - int64(ox))
		cols[14].int(int64(math.Round(y*worldUnits)) - int64(oy))
		cols[15].uint(uint64(h.Capacity))
		names = append(names, h.Name)
	}
	for _, g := range t.goals {
		x, y := lngLatToWorld(g.lon, g.lat)
		cols[16].uint(uint64(g.kind))
		cols[16].int(int64(math.Round(x*worldUnits)) - int64(ox))
		cols[16].int(int64(math.Round(y*worldUnits)) - int64(oy))
		cols[16].uint(uint64(g.ele))
		names = append(names, g.name)
	}
	cols[17].WriteString(strings.Join(names, "\n"))
	for _, v := range []int{version, len(nodes), len(t.pieces), len(t.heads), len(t.goals)} {
		head.uint(uint64(v))
	}
	return pack(cols...)
}

// writeTiles writes the network to public/trails and the list of tiles to src/data.
func writeTiles(repo string, g *graph, d *dem, glaciers map[pos]bool, structures map[[2]int32]bool, heads []trailhead, goals []goal) {
	dir := repo + "/public/trails"
	check(os.RemoveAll(dir))
	tiles := map[[2]int32]*tile{}
	get := func(k [2]int32) *tile {
		if tiles[k] == nil {
			tiles[k] = &tile{}
		}
		return tiles[k]
	}
	var mu sync.Mutex
	places := map[int32]point{}
	points := 0
	parallel(len(g.edges), 64, func(i int) {
		e := &g.edges[i]
		pts := g.shape(e, d, structures)
		a := e.attr
		ice := 0.0
		for k := 1; k < len(e.pts); k++ {
			if x, y := g.n.world(e.pts[k]); glaciers[glacierCell(x, y)] {
				ice += g.n.dist(e.pts[k-1], e.pts[k])
			}
		}
		if ice >= min(glacierMinM, e.len*0.6) && ice > 30 {
			a |= onGlacier
		}
		mu.Lock()
		defer mu.Unlock()
		for k, node := range [2]int32{e.a(), e.b()} {
			if g.fixed[node] && len(pts) > 0 {
				places[node] = pts[k*(len(pts)-1)]
			}
		}
		if len(pts) < 2 {
			return
		}
		plain := 0.0
		for k := 1; k < len(pts); k++ {
			plain += math.Hypot(float64(pts[k].x-pts[k-1].x), float64(pts[k].y-pts[k-1].y))
		}
		plain *= worldM(float64(pts[0].y)/worldUnits) / worldUnits
		ratio := int(math.Round((e.len/plain - 1) * 100))
		spread(pts, func(t [2]int32, part []point) {
			points += len(part)
			get(t).pieces = append(get(t).pieces, tilePiece{a, min(100, max(0, ratio)), part})
		})
	})
	attached := 0
	for i := range heads {
		if p, ok := places[heads[i].node]; ok {
			heads[i].point = p
			attached++
			// On a border the trailhead goes to a tile that has its node
			k := [2]int32{p.x / tileUnits, p.y / tileUnits}
			if t := tiles[k]; t != nil && t.hasNode(p) {
				t.heads = append(t.heads, &heads[i])
			}
		}
	}
	inTiles := 0
	for i := range goals {
		if goals[i].reach == 2 {
			continue
		}
		x, y := lngLatToWorld(goals[i].lon, goals[i].lat)
		if t := tiles[[2]int32{int32(x * (1 << tileZ)), int32(y * (1 << tileZ))}]; t != nil {
			t.goals = append(t.goals, &goals[i])
			inTiles++
		}
	}
	keys := make([][2]int32, 0, len(tiles))
	for k := range tiles {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, func(a, b [2]int32) int { return cmp.Or(cmp.Compare(a[0], b[0]), cmp.Compare(a[1], b[1])) })
	sizes := make([]int, len(keys))
	index := map[string][]int32{}
	for _, k := range keys {
		check(os.MkdirAll(fmt.Sprintf("%s/%d", dir, k[0]), 0o755))
		index[strconv.Itoa(int(k[0]))] = append(index[strconv.Itoa(int(k[0]))], k[1])
	}
	parallel(len(keys), 1, func(i int) {
		k := keys[i]
		data := tiles[k].encode(k[0], k[1])
		sizes[i] = len(data)
		check(os.WriteFile(fmt.Sprintf("%s/%d/%d.bin", dir, k[0], k[1]), data, 0o644))
	})
	text, err := json.Marshal(index)
	check(err)
	check(os.WriteFile(repo+"/src/data/trail-tiles-index.json", append(text, '\n'), 0o644))
	total := 0
	for _, s := range sizes {
		total += s
	}
	slices.Sort(sizes)
	logf("tiles: %d, %.1f MB, median %d KB, 95%% under %d KB, largest %d KB; %d points, %d trailheads, %d goals",
		len(sizes), float64(total)/1e6, sizes[len(sizes)/2]/1000, sizes[len(sizes)*95/100]/1000, sizes[len(sizes)-1]/1000, points, attached, inTiles)
}

func (t *tile) hasNode(p point) bool {
	return slices.ContainsFunc(t.pieces, func(q tilePiece) bool {
		a, b := q.pts[0], q.pts[len(q.pts)-1]
		return a.x == p.x && a.y == p.y || b.x == p.x && b.y == p.y
	})
}

// writeGoals writes the search list.
func writeGoals(repo string, goals []goal) {
	at := func(g *goal) pos {
		x, y := lngLatToWorld(g.lon, g.lat)
		return pos{int32(x * worldUnits / 2), int32(y * worldUnits / 2)} // About 3 m
	}
	slices.SortStableFunc(goals, func(a, b goal) int {
		p, q := at(&a), at(&b)
		return cmp.Compare(morton(uint32(p.x), uint32(p.y)), morton(uint32(q.x), uint32(q.y)))
	})
	cols := make([]*column, 9)
	for i := range cols {
		cols[i] = &column{}
	}
	regions := map[string]int{}
	var regionNames, names, alts []string
	prev := pos{}
	altAt := 0
	for i := range goals {
		g := &goals[i]
		p := at(g)
		cols[1].int(int64(p.x - prev.x))
		cols[2].int(int64(p.y - prev.y))
		prev = p
		cols[3].uint(uint64(g.ele))
		cols[4].uint(uint64(g.kind | g.reach<<3))
		cols[5].uint(uint64(g.rank))
		r, ok := regions[g.region]
		if !ok {
			r = len(regionNames)
			regions[g.region] = r
			regionNames = append(regionNames, g.region)
		}
		cols[6].uint(uint64(r))
		names = append(names, g.name)
		if g.alt != "" {
			cols[7].uint(uint64(i - altAt))
			altAt = i
			alts = append(alts, g.alt)
		}
	}
	for _, v := range []int{version, len(goals), len(regionNames), len(alts)} {
		cols[0].uint(uint64(v))
	}
	cols[8].WriteString(strings.Join(slices.Concat(regionNames, names, alts), "\n"))
	data := pack(cols...)
	check(os.WriteFile(repo+"/public/trails/goals.bin", data, 0o644))
	count := map[int]int{}
	reach := map[int]int{}
	for _, g := range goals {
		count[g.kind]++
		reach[g.reach]++
	}
	logf("goals.bin: %d goals, %d KB, by kind %v, by reach %v, %d regions, %d with other names", len(goals), len(data)/1000, count, reach, len(regionNames), len(alts))
}
