package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"sync"
)

type way struct {
	id   int64
	t    tags
	refs []uint64
}

func readWay(r *bufio.Reader, buf *[]byte) (way, error) {
	id, err := binary.ReadUvarint(r)
	if err == io.EOF {
		return way{}, err
	}
	check(err)
	u := func() int { v, err := binary.ReadUvarint(r); check(err); return int(v) }
	str := func() string {
		n := u()
		if cap(*buf) < n {
			*buf = make([]byte, n*2)
		}
		b := (*buf)[:n]
		_, err := io.ReadFull(r, b)
		check(err)
		return string(b)
	}
	w := way{id: int64(id), t: tags{}}
	for n := u(); n > 0; n-- {
		k := str()
		w.t[k] = str()
	}
	w.refs = make([]uint64, u())
	p := uint64(0)
	for i := range w.refs {
		v, err := binary.ReadVarint(r)
		check(err)
		p += uint64(v)
		w.refs[i] = p
	}
	return w, nil
}

// piece is a run of a way's nodes inside the box.
type piece struct {
	n []uint64
	c []int32 // lon, lat pairs
}

func (x *index) pieces(refs []uint64) (out []piece) {
	var p piece
	flush := func() {
		if len(p.n) > 1 {
			out = append(out, p)
		}
		p = piece{}
	}
	for _, id := range refs {
		lon, lat, ok := x.at(id)
		if !ok {
			flush()
			continue
		}
		p.n = append(p.n, id)
		p.c = append(p.c, lon, lat)
	}
	flush()
	return
}
func (p *piece) metres() float64 {
	s := 0.0
	for i := 2; i < len(p.c); i += 2 {
		s += dist(p.c[i-2], p.c[i-1], p.c[i], p.c[i+1])
	}
	return s
}
func dist(lon1, lat1, lon2, lat2 int32) float64 {
	const m = 0.0111319490793 // metres per 1e-7 degree
	dy := float64(lat2-lat1) * m
	dx := float64(lon2-lon1) * m * math.Cos(float64(lat1)/2e7*math.Pi/180+float64(lat2)/2e7*math.Pi/180)
	return math.Hypot(dx, dy)
}
func (p *piece) inAlps() bool {
	for i := 1; i < len(p.c); i += 2 {
		if p.c[i] <= alpsN {
			return true
		}
	}
	return false
}
func (p *piece) line(id int64, part int, t tags, extra string) []byte {
	b := make([]byte, 0, 64+len(p.n)*34)
	b = append(b, `{"id":`...)
	b = strconv.AppendInt(b, id, 10)
	if part > 0 {
		b = append(b, `,"part":`...)
		b = strconv.AppendInt(b, int64(part), 10)
	}
	b = append(b, extra...)
	b = append(b, `,"t":`...)
	b = append(b, jsonOf(t)...)
	b = append(b, `,"n":[`...)
	for i, n := range p.n {
		if i > 0 {
			b = append(b, ',')
		}
		b = strconv.AppendUint(b, n, 10)
	}
	b = append(b, `],"c":[`...)
	for i, v := range p.c {
		if i > 0 {
			b = append(b, ',')
		}
		b = strconv.AppendInt(b, int64(v), 10)
	}
	return append(b, "]}\n"...)
}

type noEsc struct{ b []byte }

func (n *noEsc) Write(p []byte) (int, error) { n.b = append(n.b, p...); return len(p), nil }
func jsonOf(v any) []byte {
	var n noEsc
	e := json.NewEncoder(&n)
	e.SetEscapeHTML(false)
	check(e.Encode(v))
	return n.b[:len(n.b)-1]
}

type info struct {
	m                      float64
	alps                   bool
	lon0, lat0, lon1, lat1 int32 // bbox
	layer                  string
}

func areaCentre(ring []int32) (lon, lat, m2 float64) {
	n := len(ring) / 2
	ox, oy := float64(ring[0]), float64(ring[1])
	var a, cx, cy float64
	for i := 0; i < n; i++ {
		j := (i + 1) % n
		x1, y1, x2, y2 := float64(ring[2*i])-ox, float64(ring[2*i+1])-oy, float64(ring[2*j])-ox, float64(ring[2*j+1])-oy
		c := x1*y2 - x2*y1
		a += c
		cx += (x1 + x2) * c
		cy += (y1 + y2) * c
	}
	const m = 0.0111319490793
	if a == 0 {
		return ox, oy, 0
	}
	return ox + cx/(3*a), oy + cy/(3*a), math.Abs(a/2) * m * m * math.Cos(oy/1e7*math.Pi/180)
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }

func resolve() {
	x := loadIndex()
	rels := readRelations()
	member, polyMember := map[int64]bool{}, map[int64]bool{}
	for _, r := range rels {
		for _, m := range r.M {
			if m.T != "w" {
				continue
			}
			if r.T["type"] == "multipolygon" {
				polyMember[m.ID] = true
			} else {
				member[m.ID] = true
			}
		}
	}
	files := map[string]*bufio.Writer{}
	var closers []func()
	open := func(name string) *bufio.Writer {
		if files[name] == nil {
			w, d := create("out/" + name + ".ndjson")
			files[name] = w
			closers = append(closers, d)
		}
		return files[name]
	}
	// POI nodes first, areas are added to the same files.
	for _, k := range []string{"peaks", "huts", "parkings", "stops", "places"} {
		if b, err := os.ReadFile(*dir + "/work/node-" + k + ".ndjson"); err == nil {
			_, err = open(k).Write(b)
			check(err)
		}
	}
	var mu sync.Mutex
	stats := map[string]float64{}
	infos := map[int64]info{}
	rings := map[int64]piece{}
	broken := map[int64]bool{} // polygon members cut by the box

	type result struct {
		lines map[string][]byte
		stats map[string]float64
		infos map[int64]info
		rings map[int64]piece
		cut   []int64
	}
	handle := func(batch []way) {
		r := result{map[string][]byte{}, map[string]float64{}, map[int64]info{}, map[int64]piece{}, nil}
		put := func(layer string, b []byte) { r.lines[layer] = append(r.lines[layer], b...) }
		for _, w := range batch {
			ps := x.pieces(w.refs)
			if len(ps) == 0 {
				continue
			}
			t := w.t
			inf := info{lon0: math.MaxInt32, lat0: math.MaxInt32, lon1: math.MinInt32, lat1: math.MinInt32}
			for i := range ps {
				inf.m += ps[i].metres()
				inf.alps = inf.alps || ps[i].inAlps()
				for j := 0; j < len(ps[i].c); j += 2 {
					inf.lon0, inf.lon1 = min(inf.lon0, ps[i].c[j]), max(inf.lon1, ps[i].c[j])
					inf.lat0, inf.lat1 = min(inf.lat0, ps[i].c[j+1]), max(inf.lat1, ps[i].c[j+1])
				}
			}
			emit := func(layer string, tg tags) {
				if layer != "ski" { // ski is an extra copy of a way that may be a trail too
					inf.layer = layer
				}
				r.stats[layer+" ways"]++
				r.stats[layer+" km"] += inf.m / 1000
				r.stats[layer+" nodes"] += float64(len(w.refs))
				for i := range ps {
					put(layer, ps[i].line(w.id, i, tg, ""))
				}
			}
			closed := len(w.refs) > 3 && w.refs[0] == w.refs[len(w.refs)-1]
			whole := len(ps) == 1 && len(ps[0].n) == len(w.refs)
			if polyMember[w.id] {
				if whole {
					r.rings[w.id] = ps[0]
				} else {
					r.cut = append(r.cut, w.id)
				}
			}
			switch {
			case isRoad(t) || isCarCarrier(t):
				emit("roads", pick(t, roadKeys))
			case isService(t) && inf.alps:
				emit("roads", pick(t, roadKeys))
				r.stats["service ways"]++
				r.stats["service km"] += inf.m / 1000
			case isTrail(t) && inf.alps:
				emit("trails", pick(t, trailKeys))
				h := t["highway"]
				r.stats["trail "+h+" km"] += inf.m / 1000
				if t["sac_scale"] != "" {
					r.stats["trail "+h+" with sac_scale km"] += inf.m / 1000
					r.stats["sac_scale "+t["sac_scale"]+" km"] += inf.m / 1000
				}
			}
			if !inf.alps {
				r.infos[w.id] = inf
				continue
			}
			if isPiste(t) {
				emit("ski", most(t))
				if isSkitour(t) {
					r.stats["skitour ways"]++
					r.stats["skitour way km"] += inf.m / 1000
				}
			}
			if k := poiKind(t, true); k != "" && len(ps[0].c) > 0 {
				p := poi{ID: w.id, OSM: "w", T: poiTags(k, t)}
				if closed && whole {
					lon, lat, a := areaCentre(ps[0].c)
					p.Lon, p.Lat, p.Area = math.Round(lon)/1e7, math.Round(lat)/1e7, math.Round(a)
				} else {
					p.Lon, p.Lat = deg(int64(ps[0].c[0])), deg(int64(ps[0].c[1]))
				}
				if k == "glaciers" {
					if closed && whole {
						put(k, append(jsonOf(map[string]any{"id": w.id, "osm": "w", "area_m2": p.Area, "t": p.T, "outer": [][]int32{ps[0].c}, "inner": [][]int32{}}), '\n'))
						r.stats[k]++
					}
				} else {
					put(k, append(jsonOf(p), '\n'))
				}
			}
			if member[w.id] {
				if inf.layer == "" && !isPiste(t) {
					emit("member_ways", most(t))
				}
			}
			r.infos[w.id] = inf
		}
		mu.Lock()
		for k, b := range r.lines {
			_, err := open(k).Write(b)
			check(err)
		}
		for k, v := range r.stats {
			stats[k] += v
		}
		for k, v := range r.infos {
			if member[k] || polyMember[k] {
				infos[k] = v
			}
		}
		for k, v := range r.rings {
			rings[k] = v
		}
		for _, k := range r.cut {
			broken[k] = true
		}
		mu.Unlock()
	}
	f, err := os.Open(*dir + "/work/ways.bin")
	check(err)
	br := bufio.NewReaderSize(f, 8<<20)
	batches := make(chan []way, 8)
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for b := range batches {
				handle(b)
			}
		}()
	}
	var batch []way
	var buf []byte
	for {
		w, err := readWay(br, &buf)
		if err != nil {
			break
		}
		if batch = append(batch, w); len(batch) == 4096 {
			batches <- batch
			batch = nil
		}
	}
	batches <- batch
	close(batches)
	wg.Wait()

	// Relations. A relation is in when a member way touches the Alps box, or a child relation is in.
	in := map[int64]bool{}
	for _, r := range rels {
		for _, m := range r.M {
			if m.T == "w" && infos[m.ID].alps {
				in[r.ID] = true
			}
		}
	}
	for range 3 {
		for _, r := range rels {
			for _, m := range r.M {
				if m.T == "r" && in[m.ID] && r.T["type"] != "multipolygon" {
					in[r.ID] = true
				}
			}
		}
	}
	for _, r := range rels {
		if !in[r.ID] {
			continue
		}
		if r.T["type"] == "multipolygon" {
			outer, inner, ok := assemble(r, rings, broken)
			stats["polygon relations"]++
			if !ok {
				stats["polygon relations incomplete"]++
			}
			if len(outer) == 0 {
				stats["polygon relations dropped"]++
				continue
			}
			var best poi
			sum := 0.0
			big := 0.0
			for _, o := range outer {
				lon, lat, a := areaCentre(o)
				sum += a
				if a >= big {
					big = a
					best.Lon, best.Lat = math.Round(lon)/1e7, math.Round(lat)/1e7
				}
			}
			for _, o := range inner {
				_, _, a := areaCentre(o)
				sum -= a
			}
			if r.Kind == "glaciers" || r.Kind == "ski" {
				name := r.Kind
				if name == "ski" {
					name = "ski_areas"
				}
				if inner == nil {
					inner = [][]int32{}
				}
				_, err := open(name).Write(append(jsonOf(map[string]any{"id": r.ID, "osm": "r", "area_m2": math.Round(sum), "complete": ok, "t": r.T, "outer": outer, "inner": inner}), '\n'))
				check(err)
				stats[r.Kind+" polygons"]++
				continue
			}
			best.ID, best.OSM, best.Area, best.T = r.ID, "r", math.Round(sum), poiTags(r.Kind, r.T)
			_, err := open(r.Kind).Write(append(jsonOf(best), '\n'))
			check(err)
			continue
		}
		km, missing, nw, nr := 0.0, 0, 0, 0
		bb := info{lon0: math.MaxInt32, lat0: math.MaxInt32, lon1: math.MinInt32, lat1: math.MinInt32}
		for _, m := range r.M {
			if m.T == "r" {
				nr++
			}
			if m.T != "w" {
				continue
			}
			nw++
			i, ok := infos[m.ID]
			if !ok {
				missing++
				continue
			}
			km += i.m / 1000
			bb.lon0, bb.lat0 = min(bb.lon0, i.lon0), min(bb.lat0, i.lat0)
			bb.lon1, bb.lat1 = max(bb.lon1, i.lon1), max(bb.lat1, i.lat1)
		}
		o := map[string]any{"id": r.ID, "km": math.Round(km*100) / 100, "ways": nw, "missing": missing, "t": r.T, "m": r.M}
		if nr > 0 {
			o["relations"] = nr
		}
		if nw > missing {
			o["bbox"] = []float64{deg(int64(bb.lon0)), deg(int64(bb.lat0)), deg(int64(bb.lon1)), deg(int64(bb.lat1))}
		}
		_, err := open("rel_" + r.Kind).Write(append(jsonOf(o), '\n'))
		check(err)
		stats["rel "+r.Kind]++
	}
	for _, d := range closers {
		d()
	}
	for k, v := range stats {
		stats[k] = round1(v)
	}
	b, _ := json.MarshalIndent(stats, "", " ")
	check(os.WriteFile(*dir+"/out/stats.json", b, 0o644))
	fmt.Println(string(b))
}

// assemble joins member ways into rings by their end nodes.
func assemble(r relation, rings map[int64]piece, broken map[int64]bool) (outer, inner [][]int32, ok bool) {
	ok = true
	for _, role := range []string{"outer", "inner"} {
		var open []piece
		for _, m := range r.M {
			if m.T != "w" || (m.Role == "inner") != (role == "inner") {
				continue
			}
			p, have := rings[m.ID]
			if !have {
				ok = false
				continue
			}
			open = append(open, p)
		}
		used := make([]bool, len(open))
		for i := range open {
			if used[i] {
				continue
			}
			used[i] = true
			n := append([]uint64{}, open[i].n...)
			c := append([]int32{}, open[i].c...)
			for n[0] != n[len(n)-1] {
				found := false
				for j := range open {
					if used[j] {
						continue
					}
					q := open[j]
					l := len(q.n)
					if q.n[0] == n[len(n)-1] {
						n = append(n, q.n[1:]...)
						c = append(c, q.c[2:]...)
					} else if q.n[l-1] == n[len(n)-1] {
						for k := l - 2; k >= 0; k-- {
							n = append(n, q.n[k])
							c = append(c, q.c[2*k], q.c[2*k+1])
						}
					} else {
						continue
					}
					used[j], found = true, true
					break
				}
				if !found {
					break
				}
			}
			if n[0] != n[len(n)-1] || len(n) < 4 {
				ok = false
				continue
			}
			if role == "outer" {
				outer = append(outer, c)
			} else {
				inner = append(inner, c)
			}
		}
	}
	return
}
