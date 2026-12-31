package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"math/bits"
	"os"
	"syscall"
	"time"
	"unsafe"
)

const maxID = uint64(16) << 30

// Boxes in 1e-7 degrees.
const (
	w0, e0, s0, n0 = 45000000, 175000000, 435000000, 502000000
	alpsN          = 485000000
)

var dir = flag.String("dir", "", "data directory")
var limit = flag.Int64("limit", 0, "bytes to read from the start of the section (for a trial)")
var dl = flag.Int("dl", 24, "parallel downloads")

func inBox(lon, lat int64) bool { return lon >= w0 && lon <= e0 && lat >= s0 && lat <= n0 }

type bounds struct{ Nodes, Ways, Relations, End int64 }

func create(name string) (*bufio.Writer, func()) {
	f, err := os.Create(*dir + "/" + name)
	check(err)
	w := bufio.NewWriterSize(f, 4<<20)
	return w, func() { check(w.Flush()); check(f.Close()) }
}
func check(err error) {
	if err != nil {
		panic(err)
	}
}
func readBounds() (b bounds) {
	d, err := os.ReadFile(*dir + "/work/bounds.json")
	check(err)
	check(json.Unmarshal(d, &b))
	return
}
func to(a, b int64) int64 {
	if *limit > 0 {
		return min(b, a+*limit)
	}
	return b
}

func flagStrings(bl *block, f []bool) []bool {
	f = f[:0]
	for _, s := range bl.strs {
		f = append(f, len(s) < 20 && interest[string(s)])
	}
	return f
}

type member struct {
	T    string
	ID   int64
	Role string
}

func (m member) MarshalJSON() ([]byte, error) { return json.Marshal([]any{m.T, m.ID, m.Role}) }
func (m *member) UnmarshalJSON(b []byte) error {
	return json.Unmarshal(b, &[]any{&m.T, &m.ID, &m.Role})
}

type relation struct {
	ID   int64    `json:"id"`
	Kind string   `json:"kind,omitempty"`
	T    tags     `json:"t"`
	M    []member `json:"m"`
}

func relations() {
	b := readBounds()
	w, done := create("work/relations.ndjson")
	count := map[string]int{}
	scan(b.Relations, to(b.Relations, b.End), *dl, 4, func() func(*chunk, func(func(*block))) any {
		var fl []bool
		return func(c *chunk, blocks func(func(*block))) any {
			var out []relation
			blocks(func(bl *block) {
				fl = flagStrings(bl, fl)
				for _, g := range bl.groups {
					r := rd{g, 0}
					for r.more() {
						k := r.u()
						if k>>3 != 4 {
							r.skip(k & 7)
							continue
						}
						id, ks, vs, rest := parseHead(r.bytes(), fl)
						if ks == nil {
							continue
						}
						t := mkTags(bl, ks, vs)
						kind := relKind(t)
						if kind == "" {
							continue
						}
						rel := relation{ID: id, Kind: kind, T: most(t)}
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
							rel.M = append(rel.M, member{[]string{"n", "w", "r"}[types.u()], ref, string(bl.strs[roles.u()])})
						}
						out = append(out, rel)
					}
				}
			})
			return out
		}
	}, func(o any) {
		enc := json.NewEncoder(w)
		enc.SetEscapeHTML(false)
		for _, r := range o.([]relation) {
			count[r.Kind]++
			check(enc.Encode(r))
		}
	})
	done()
	fmt.Println("relations worldwide", count)
}

// parseHead reads id, keys and values; ks is nil when no key is of interest. rest starts at field 4.
func parseHead(b []byte, fl []bool) (id int64, ks, vs []byte, rest rd) {
	r := rd{b, 0}
	for r.more() {
		p := r.p
		k := r.u()
		switch k >> 3 {
		case 1:
			id = int64(r.u())
		case 2:
			ks = r.bytes()
		case 3:
			vs = r.bytes()
		default:
			r.p = p
			rest = r
			goto out
		}
	}
	rest = r
out:
	x := rd{ks, 0}
	for x.more() {
		if fl[x.u()] {
			return
		}
	}
	return id, nil, nil, rest
}
func mkTags(bl *block, ks, vs []byte) tags {
	t := tags{}
	k, v := rd{ks, 0}, rd{vs, 0}
	for k.more() {
		t[string(bl.strs[k.u()])] = string(bl.strs[v.u()])
	}
	return t
}

type poi struct {
	ID   int64   `json:"id"`
	OSM  string  `json:"osm"`
	Lon  float64 `json:"lon"`
	Lat  float64 `json:"lat"`
	Area float64 `json:"area_m2,omitempty"`
	T    tags    `json:"t"`
	kind string
}

type nodeOut struct {
	ids  []uint64
	pos  []int32
	pois []poi
	n    int
}

func deg(v int64) float64 { return float64(v) / 1e7 }

func nodes() {
	b := readBounds()
	bm := make([]uint64, maxID/64)
	w, done := create("work/coords.bin") // int32 lon, int32 lat (1e-7 deg), in id order, for every bit set in nodes.bitmap
	pw := map[string]*json.Encoder{}
	var closers []func()
	total, all := 0, 0
	count := map[string]int{}
	scan(b.Nodes, to(b.Nodes, b.Ways), *dl, 5, func() func(*chunk, func(func(*block))) any {
		var fl []bool
		return func(c *chunk, blocks func(func(*block))) any {
			o := &nodeOut{}
			blocks(func(bl *block) {
				fl = flagStrings(bl, fl)
				for _, g := range bl.groups {
					r := rd{g, 0}
					for r.more() {
						k := r.u()
						if k>>3 != 2 {
							if k>>3 == 1 {
								panic("plain node")
							}
							r.skip(k & 7)
							continue
						}
						d := rd{r.bytes(), 0}
						var ids, la, lo, kv rd
						for d.more() {
							k := d.u()
							switch k >> 3 {
							case 1:
								ids = rd{d.bytes(), 0}
							case 8:
								la = rd{d.bytes(), 0}
							case 9:
								lo = rd{d.bytes(), 0}
							case 10:
								kv = rd{d.bytes(), 0}
							default:
								d.skip(k & 7)
							}
						}
						var id, lat, lon int64
						hasKV := len(kv.b) > 0
						for ids.more() {
							o.n++
							id += ids.s()
							lat += la.s()
							lon += lo.s()
							in := inBox(lon, lat)
							if in {
								o.ids = append(o.ids, uint64(id))
								o.pos = append(o.pos, int32(lon), int32(lat))
							}
							if hasKV {
								start, want := kv.p, false
								for {
									k := kv.u()
									if k == 0 {
										break
									}
									want = want || fl[k]
									kv.u()
								}
								if in && want && lat <= alpsN {
									t := tags{}
									x := rd{kv.b, start}
									for k := x.u(); k != 0; k = x.u() {
										t[string(bl.strs[k])] = string(bl.strs[x.u()])
									}
									if kind := poiKind(t, false); kind != "" {
										o.pois = append(o.pois, poi{ID: id, OSM: "n", Lon: deg(lon), Lat: deg(lat), T: poiTags(kind, t), kind: kind})
									}
								}
							}
						}
					}
				}
			})
			return o
		}
	}, func(x any) {
		o := x.(*nodeOut)
		for _, id := range o.ids {
			bm[id/64] |= 1 << (id % 64)
		}
		if len(o.pos) > 0 {
			_, err := w.Write(unsafe.Slice((*byte)(unsafe.Pointer(&o.pos[0])), len(o.pos)*4))
			check(err)
		}
		total += len(o.ids)
		all += o.n
		for _, p := range o.pois {
			if pw[p.kind] == nil {
				f, d := create("work/node-" + p.kind + ".ndjson")
				closers = append(closers, d)
				pw[p.kind] = json.NewEncoder(f)
				pw[p.kind].SetEscapeHTML(false)
			}
			count[p.kind]++
			check(pw[p.kind].Encode(p))
		}
	})
	done()
	for _, d := range closers {
		d()
	}
	f, err := os.Create(*dir + "/work/nodes.bitmap")
	check(err)
	bw := bufio.NewWriterSize(f, 1<<20)
	_, err = bw.Write(unsafe.Slice((*byte)(unsafe.Pointer(&bm[0])), len(bm)*8))
	check(err)
	check(bw.Flush())
	check(f.Close())
	fmt.Println("nodes read", all, "in box", total, count)
}

func mmap(name string) []byte {
	f, err := os.Open(*dir + "/" + name)
	check(err)
	st, _ := f.Stat()
	b, err := syscall.Mmap(int(f.Fd()), 0, int(st.Size()), syscall.PROT_READ, syscall.MAP_SHARED)
	check(err)
	return b
}
func bitmap() []uint64 {
	b, err := os.ReadFile(*dir + "/work/nodes.bitmap")
	check(err)
	return unsafe.Slice((*uint64)(unsafe.Pointer(&b[0])), len(b)/8)
}

func readRelations() (out []relation) {
	f, err := os.Open(*dir + "/work/relations.ndjson")
	check(err)
	d := json.NewDecoder(bufio.NewReaderSize(f, 1<<20))
	for d.More() {
		var r relation
		check(d.Decode(&r))
		out = append(out, r)
	}
	return
}
func memberWays() map[int64]bool {
	m := map[int64]bool{}
	for _, r := range readRelations() {
		for _, x := range r.M {
			if x.T == "w" {
				m[x.ID] = true
			}
		}
	}
	return m
}

// ways writes work/ways.bin: records of uvarint id, tag count, (len key, len value)*, ref count, zigzag ref deltas.
func ways() {
	b := readBounds()
	bm := bitmap()
	mem := memberWays()
	fmt.Println("member ways worldwide", len(mem))
	w, done := create("work/ways.bin")
	kept, all := 0, 0
	type res struct {
		b       []byte
		n, seen int
	}
	scan(b.Ways, to(b.Ways, b.Relations), *dl, 5, func() func(*chunk, func(func(*block))) any {
		var fl []bool
		var refs []uint64
		return func(c *chunk, blocks func(func(*block))) any {
			var o res
			blocks(func(bl *block) {
				fl = flagStrings(bl, fl)
				for _, g := range bl.groups {
					r := rd{g, 0}
					for r.more() {
						k := r.u()
						if k>>3 != 3 {
							r.skip(k & 7)
							continue
						}
						o.seen++
						raw := r.bytes()
						id, ks, vs, rest := parseHead(raw, fl)
						isMem := mem[id]
						if ks == nil && !isMem {
							continue
						}
						if ks == nil { // take the tags of a member anyway
							h := rd{raw, 0}
							for h.p < rest.p {
								k := h.u()
								switch k >> 3 {
								case 2:
									ks = h.bytes()
								case 3:
									vs = h.bytes()
								default:
									h.skip(k & 7)
								}
							}
						}
						t := mkTags(bl, ks, vs)
						if !isMem && !wantWay(t) {
							continue
						}
						refs = refs[:0]
						in := false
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
								refs = append(refs, uint64(v))
								in = in || bm[v>>6]>>(uint(v)&63)&1 == 1
							}
						}
						if !in {
							continue
						}
						o.n++
						o.b = binary.AppendUvarint(o.b, uint64(id))
						o.b = binary.AppendUvarint(o.b, uint64(len(t)))
						for k, v := range t {
							o.b = binary.AppendUvarint(o.b, uint64(len(k)))
							o.b = append(o.b, k...)
							o.b = binary.AppendUvarint(o.b, uint64(len(v)))
							o.b = append(o.b, v...)
						}
						o.b = binary.AppendUvarint(o.b, uint64(len(refs)))
						p := uint64(0)
						for _, v := range refs {
							o.b = binary.AppendVarint(o.b, int64(v-p))
							p = v
						}
					}
				}
			})
			return o
		}
	}, func(x any) {
		o := x.(res)
		_, err := w.Write(o.b)
		check(err)
		kept += o.n
		all += o.seen
	})
	done()
	fmt.Println("ways read", all, "kept", kept)
}

// index finds the position of a node by its rank in the bitmap.
type index struct {
	bm   []uint64
	rank []uint64
	pos  []int32
}

func loadIndex() *index {
	x := &index{bm: bitmap()}
	x.rank = make([]uint64, len(x.bm)/8+1)
	n := uint64(0)
	for i, w := range x.bm {
		if i%8 == 0 {
			x.rank[i/8] = n
		}
		n += uint64(bits.OnesCount64(w))
	}
	b := mmap("work/coords.bin")
	x.pos = unsafe.Slice((*int32)(unsafe.Pointer(&b[0])), len(b)/4)
	if n*2 != uint64(len(x.pos)) {
		fatal("coords.bin does not match nodes.bitmap")
	}
	return x
}
func (x *index) at(id uint64) (int32, int32, bool) {
	i := id / 64
	if x.bm[i]>>(id%64)&1 == 0 {
		return 0, 0, false
	}
	n := x.rank[i/8]
	for j := i &^ 7; j < i; j++ {
		n += uint64(bits.OnesCount64(x.bm[j]))
	}
	n += uint64(bits.OnesCount64(x.bm[i] & (1<<(id%64) - 1)))
	return x.pos[n*2], x.pos[n*2+1], true
}

func main() {
	flag.Parse()
	check(os.MkdirAll(*dir+"/work", 0o755))
	check(os.MkdirAll(*dir+"/out", 0o755))
	for _, a := range flag.Args() {
		t := time.Now()
		switch a {
		case "bounds":
			b := bounds{0, boundary(3), boundary(4), planetSize}
			d, _ := json.Marshal(b)
			check(os.WriteFile(*dir+"/work/bounds.json", d, 0o644))
			fmt.Println(string(d))
		case "relations":
			relations()
		case "nodes":
			nodes()
		case "ways":
			ways()
		case "resolve":
			resolve()
		default:
			fatal("unknown step", a)
		}
		fmt.Printf("%s: %.0fs\n", a, time.Since(t).Seconds())
	}
}
