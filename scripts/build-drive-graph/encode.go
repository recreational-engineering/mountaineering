package main

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"sort"
)

// The file: "DRV1", the length of a JSON header, the header, then lists of varints one after the other.
// Nodes are numbered along the roads, so most of them follow the node that they are linked with.
type header struct {
	Nodes   int      `json:"nodes"`
	Links   int      `json:"links"` // edges beyond the one that ties each node to an earlier one
	Closed  int      `json:"closed"`
	Seasons []season `json:"seasons"`
}

func zigzag(v int64) uint64 { return uint64(v<<1) ^ uint64(v>>63) }

// putTimes writes the seconds there, then 0 = the same back, 1 = no way back, else the difference.
// Seconds of 0 mean that only the way back is allowed, and its seconds follow.
func putTimes(b []byte, f, r float32) []byte {
	q := func(t float32) int64 { return max(1, int64(math.Round(float64(t)))) }
	if f < 0 {
		b = binary.AppendUvarint(b, 0)
		return binary.AppendUvarint(b, uint64(q(r)))
	}
	b = binary.AppendUvarint(b, uint64(q(f)))
	switch {
	case r < 0:
		return binary.AppendUvarint(b, 1)
	case q(r) == q(f):
		return binary.AppendUvarint(b, 0)
	}
	return binary.AppendUvarint(b, zigzag(q(r)-q(f))+1)
}

func (g *graph) write(path string) {
	n := len(g.lon)
	num := make([]int32, n)
	for i := range num {
		num[i] = -1
	}
	fixed := make([]bool, n)
	for i := range fixed {
		fixed[i] = true
		for _, e := range g.adj[i] {
			fixed[i] = fixed[i] && g.edges[e].fixed
		}
	}
	type closure struct {
		edge   int
		season int16
	}
	var closed []closure
	var tie, x, y, times, links, linkTimes []byte
	order := []int32{}
	inTree := make([]bool, len(g.edges))
	type visit struct{ node, edge, parent int32 }
	grid := func(v float64) int64 { return int64(math.Round(v * 1e4)) }
	stack := []visit{{g.nearest(11.5755, 48.1374), -1, -1}}
	for len(stack) > 0 {
		v := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if num[v.node] >= 0 {
			continue
		}
		id := int32(len(order))
		num[v.node] = id
		order = append(order, v.node)
		px, py := int64(0), int64(0)
		gap := uint64(0)
		if v.edge >= 0 {
			gap = uint64(id - num[v.parent])
			px, py = grid(g.lon[v.parent]), grid(g.lat[v.parent])
			inTree[v.edge] = true
			e := &g.edges[v.edge]
			_, f := e.step(v.parent)
			_, r := e.step(v.node)
			times = putTimes(times, f, r)
			if e.season > 0 {
				closed = append(closed, closure{int(id), e.season})
			}
		}
		gap *= 2
		if fixed[v.node] {
			gap++
		}
		tie = binary.AppendUvarint(tie, gap)
		x = binary.AppendUvarint(x, zigzag(grid(g.lon[v.node])-px))
		y = binary.AppendUvarint(y, zigzag(grid(g.lat[v.node])-py))
		for _, i := range g.adj[v.node] {
			if m, _ := g.edges[i].step(v.node); num[m] < 0 {
				stack = append(stack, visit{m, i, v.node})
			}
		}
	}
	if len(order) != n {
		panic(fmt.Sprint("not connected: ", len(order), " of ", n))
	}
	type extra struct {
		u, v int32
		i    int32
	}
	var ex []extra
	for i := range g.edges {
		if !inTree[i] {
			u, v := num[g.edges[i].a], num[g.edges[i].b]
			ex = append(ex, extra{max(u, v), min(u, v), int32(i)})
		}
	}
	sort.Slice(ex, func(i, j int) bool {
		a, b := ex[i], ex[j]
		return a.u < b.u || a.u == b.u && (a.v < b.v || a.v == b.v && a.i < b.i)
	})
	last := int32(0)
	for k, e := range ex {
		links = binary.AppendUvarint(links, uint64(e.u-last))
		links = binary.AppendUvarint(links, uint64(e.u-e.v))
		last = e.u
		_, f := g.edges[e.i].step(order[e.u])
		_, r := g.edges[e.i].step(order[e.v])
		linkTimes = putTimes(linkTimes, f, r)
		if s := g.edges[e.i].season; s > 0 {
			closed = append(closed, closure{n + k, s})
		}
	}
	// Only the seasons that are left
	used := map[int16]int{}
	h := header{Nodes: n, Links: len(ex), Closed: len(closed), Seasons: []season{}}
	var shut []byte
	at := 0
	for _, c := range closed {
		if _, ok := used[c.season]; !ok {
			used[c.season] = len(h.Seasons)
			h.Seasons = append(h.Seasons, seasons[c.season-1])
		}
		shut = binary.AppendUvarint(shut, uint64(c.edge-at))
		shut = binary.AppendUvarint(shut, uint64(used[c.season]))
		at = c.edge
	}
	var buf bytes.Buffer
	z, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	head, err := json.Marshal(h)
	check(err)
	z.Write([]byte("DRV1"))
	check(binary.Write(z, binary.LittleEndian, uint32(len(head))))
	z.Write(head)
	fmt.Print("  bytes ")
	for _, b := range [][]byte{tie, x, y, times, links, linkTimes, shut} {
		fmt.Print(len(b), " ")
		z.Write(b)
	}
	check(z.Close())
	check(os.WriteFile(path, buf.Bytes(), 0o644))
	fmt.Println("gzip", buf.Len(), "nodes", n, "edges", len(g.edges), "closed", len(closed), "seasons", len(h.Seasons))
}
