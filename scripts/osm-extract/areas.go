package main

import "fmt"

// Nodes outside of this box (1e-7 degrees) are left out: wide enough for every area that reaches the map.
const (
	areaW, areaE, areaS, areaN = 0, 230000000, 400000000, 520000000
)

func isArea(t tags) bool {
	return t["boundary"] == "protected_area" || t["boundary"] == "national_park" || t["leisure"] == "nature_reserve" || t["protection_title"] != ""
}

// areas writes the outlines of protected areas to out/areas.geojsonseq, for scripts/build-places.mjs.
func areas() {
	before := interest
	interest = set("boundary leisure protection_title")
	defer func() { interest = before }()
	b := readBounds()

	var rels []relation
	scan(b.Relations, to(b.Relations, b.End), *dl, 4, func() func(*chunk, func(func(*block))) any {
		var fl []bool
		return func(c *chunk, blocks func(func(*block))) any {
			var out []relation
			blocks(func(bl *block) {
				fl = flagStrings(bl, fl)
				eachOf(bl, 4, func(raw []byte) {
					id, ks, vs, rest := parseHead(raw, fl)
					if ks == nil {
						return
					}
					t := mkTags(bl, ks, vs)
					if isArea(t) && (t["type"] == "multipolygon" || t["type"] == "boundary") {
						out = append(out, relation{ID: id, T: t, M: members(bl, rest)})
					}
				})
			})
			return out
		}
	}, func(o any) { rels = append(rels, o.([]relation)...) })
	isMember := map[int64]bool{}
	for _, r := range rels {
		for _, m := range r.M {
			if m.T == "w" {
				isMember[m.ID] = true
			}
		}
	}
	fmt.Println("relations worldwide", len(rels), "with ways", len(isMember))

	var kept []way
	scan(b.Ways, to(b.Ways, b.Relations), *dl, 5, func() func(*chunk, func(func(*block))) any {
		var fl []bool
		return func(c *chunk, blocks func(func(*block))) any {
			var out []way
			blocks(func(bl *block) {
				fl = flagStrings(bl, fl)
				eachOf(bl, 3, func(raw []byte) {
					id, ks, vs, rest := parseHead(raw, fl)
					w := way{id: id}
					if ks != nil {
						if t := mkTags(bl, ks, vs); isArea(t) {
							w.t = t
						}
					}
					if w.t == nil && !isMember[id] {
						return
					}
					for rest.more() {
						k := rest.u()
						if k>>3 != 8 {
							rest.skip(k & 7)
							continue
						}
						x := rd{rest.bytes(), 0}
						v := int64(0)
						for x.more() {
							v += x.s()
							w.refs = append(w.refs, uint64(v))
						}
					}
					out = append(out, w)
				})
			})
			return out
		}
	}, func(o any) { kept = append(kept, o.([]way)...) })

	need := make([]uint64, maxID/64)
	for _, w := range kept {
		for _, id := range w.refs {
			need[id/64] |= 1 << (id % 64)
		}
	}
	fmt.Println("ways worldwide", len(kept))

	x := &index{bm: make([]uint64, maxID/64)}
	scan(b.Nodes, to(b.Nodes, b.Ways), *dl, 5, func() func(*chunk, func(func(*block))) any {
		return func(c *chunk, blocks func(func(*block))) any {
			o := &nodeOut{}
			blocks(func(bl *block) {
				eachOf(bl, 2, func(raw []byte) {
					d := rd{raw, 0}
					var ids, la, lo rd
					for d.more() {
						k := d.u()
						switch k >> 3 {
						case 1:
							ids = rd{d.bytes(), 0}
						case 8:
							la = rd{d.bytes(), 0}
						case 9:
							lo = rd{d.bytes(), 0}
						default:
							d.skip(k & 7)
						}
					}
					var id, lat, lon int64
					for ids.more() {
						id += ids.s()
						lat += la.s()
						lon += lo.s()
						if need[id/64]>>(uint(id)%64)&1 == 1 && lon > areaW && lon < areaE && lat > areaS && lat < areaN {
							o.ids = append(o.ids, uint64(id))
							o.pos = append(o.pos, int32(lon), int32(lat))
						}
					}
				})
			})
			return o
		}
	}, func(v any) {
		o := v.(*nodeOut)
		for _, id := range o.ids {
			x.bm[id/64] |= 1 << (id % 64)
		}
		x.pos = append(x.pos, o.pos...)
	})
	x.count()
	fmt.Println("nodes in the box", len(x.pos)/2)

	w, done := create("out/areas.geojsonseq")
	written := map[string]int{}
	put := func(osm string, id int64, t tags, polygons [][][][2]float64) {
		t["osm"] = fmt.Sprint(osm, id)
		_, err := w.Write(append(jsonOf(map[string]any{"type": "Feature", "properties": t, "geometry": map[string]any{"type": "MultiPolygon", "coordinates": polygons}}), '\n'))
		check(err)
		written[osm]++
	}
	rings := map[int64]piece{}
	cut := map[int64]bool{}
	for _, v := range kept {
		ps := x.pieces(v.refs)
		if len(ps) != 1 || len(ps[0].n) != len(v.refs) {
			cut[v.id] = len(ps) > 0
			continue
		}
		if isMember[v.id] {
			rings[v.id] = ps[0]
		}
		if v.t != nil && len(v.refs) > 3 && v.refs[0] == v.refs[len(v.refs)-1] {
			put("w", v.id, v.t, [][][][2]float64{{ringOf(ps[0].c)}})
		}
	}
	for _, r := range rels {
		closeGap(r, rings)
		outer, inner, ok := assemble(r, rings, cut)
		if len(outer) == 0 {
			for _, m := range r.M {
				if _, have := rings[m.ID]; have && m.T == "w" {
					fmt.Println("no closed outline:", r.ID, r.T["name"])
					break
				}
			}
			continue
		}
		if !ok {
			written["incomplete"]++
			fmt.Println("incomplete:", r.ID, r.T["name"])
		}
		polygons := make([][][][2]float64, len(outer))
		size := make([]float64, len(outer))
		for i, o := range outer {
			polygons[i] = [][][2]float64{ringOf(o)}
			_, _, size[i] = areaCentre(o)
		}
		for _, hole := range inner {
			best := -1
			for i, o := range outer {
				if isWithin(hole, o) && (best < 0 || size[i] < size[best]) {
					best = i
				}
			}
			if best >= 0 {
				polygons[best] = append(polygons[best], ringOf(hole))
			}
		}
		put("r", r.ID, r.T, polygons)
	}
	done()
	fmt.Println("areas", written)
}

// closeGap ties the ends of an outline that lacks a short stretch, up to 2 % of its length.
func closeGap(r relation, rings map[int64]piece) {
	degree := map[uint64]int{}
	at := map[uint64][2]int32{}
	owner := map[uint64]int64{}
	length := 0.0
	for _, m := range r.M {
		p, have := rings[m.ID]
		if m.T != "w" || m.Role == "inner" {
			continue
		}
		if !have {
			return
		}
		length += p.metres()
		for _, i := range []int{0, len(p.n) - 1} {
			degree[p.n[i]]++
			at[p.n[i]] = [2]int32{p.c[2*i], p.c[2*i+1]}
			owner[p.n[i]] = m.ID
		}
	}
	var loose []uint64
	for n, d := range degree {
		if d%2 == 1 {
			loose = append(loose, n)
		}
	}
	if len(loose) != 2 {
		return
	}
	a, b := loose[0], loose[1]
	gap := dist(at[a][0], at[a][1], at[b][0], at[b][1])
	fmt.Printf("gap: %d %s %.0f of %.0f m\n", r.ID, r.T["name"], gap, length)
	if gap > 0.02*length {
		return
	}
	p := rings[owner[a]]
	n, c := append([]uint64{}, p.n...), append([]int32{}, p.c...)
	if n[len(n)-1] == a {
		n, c = append(n, b), append(c, at[b][0], at[b][1])
	} else {
		n, c = append([]uint64{b}, n...), append([]int32{at[b][0], at[b][1]}, c...)
	}
	rings[owner[a]] = piece{n, c}
}

func ringOf(c []int32) [][2]float64 {
	out := make([][2]float64, len(c)/2)
	for i := range out {
		out[i] = [2]float64{deg(int64(c[2*i])), deg(int64(c[2*i+1]))}
	}
	return out
}

// isWithin tells if most of the points of a ring lie in another, as rings may touch.
func isWithin(ring, outer []int32) bool {
	inside, n := 0, 0
	step := max(1, len(ring)/2/9)
	for i := 0; i+1 < len(ring)/2; i += step {
		px, py := float64(ring[2*i]), float64(ring[2*i+1])
		in := false
		for j := 2; j+1 < len(outer); j += 2 {
			x1, y1, x2, y2 := float64(outer[j-2]), float64(outer[j-1]), float64(outer[j]), float64(outer[j+1])
			if (y1 > py) != (y2 > py) && px < (x2-x1)*(py-y1)/(y2-y1)+x1 {
				in = !in
			}
		}
		n++
		if in {
			inside++
		}
	}
	return inside*2 > n
}

// eachOf calls f with every nodes (2), way (3) or relation (4) message of a block.
func eachOf(bl *block, field uint64, f func(raw []byte)) {
	for _, g := range bl.groups {
		r := rd{g, 0}
		for r.more() {
			k := r.u()
			if uint64(k>>3) != field {
				r.skip(k & 7)
				continue
			}
			f(r.bytes())
		}
	}
}

func members(bl *block, rest rd) (out []member) {
	var roles, refs, types rd
	for rest.more() {
		k := rest.u()
		switch k >> 3 {
		case 8:
			roles = rd{rest.bytes(), 0}
		case 9:
			refs = rd{rest.bytes(), 0}
		case 10:
			types = rd{rest.bytes(), 0}
		default:
			rest.skip(k & 7)
		}
	}
	ref := int64(0)
	for refs.more() {
		ref += refs.s()
		out = append(out, member{[]string{"n", "w", "r"}[types.u()], ref, string(bl.strs[roles.u()])})
	}
	return
}
