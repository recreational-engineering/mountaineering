package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"slices"
)

// compare prints the drive times of the reference pairs.
func (g *graph) compare(path string) {
	b, err := os.ReadFile(path)
	check(err)
	var f struct {
		Pairs []struct {
			From, To                           string
			FromLat, FromLng, ToLat, ToLng     float64
			TargetMinutes                      float64
			AcceptMinMinutes, AcceptMaxMinutes float64
		}
	}
	check(json.Unmarshal(b, &f))
	var off []float64
	misses := 0
	dist := map[int32][]float32{}
	vias := map[int32][]int32{}
	for _, p := range f.Pairs {
		a, z := g.nearestOpen(p.FromLng, p.FromLat), g.nearestOpen(p.ToLng, p.ToLat)
		if dist[a] == nil {
			dist[a], vias[a] = g.dijkstra([]int32{a}, func(e *edge) bool { return true })
		}
		t := float64(dist[a][z]) / 60
		off = append(off, math.Abs(t/p.TargetMinutes-1))
		mark := ""
		if t < p.AcceptMinMinutes || t > p.AcceptMaxMinutes {
			mark = "MISS"
			misses++
		}
		km, sec := [13]float64{}, [13]float64{}
		total := 0.0
		for n := z; vias[a][n] >= 0; {
			e := &g.edges[vias[a][n]]
			m := e.a
			if m == n {
				m = e.b
			}
			_, s := e.step(m)
			km[e.class] += float64(e.length) / 1000
			sec[e.class] += float64(s)
			total += float64(e.length) / 1000
			n = m
		}
		fmt.Printf("  %-10s %-14s %4.0f target %4.0f (%.0f-%.0f) %+5.1f%% %4s %5.0f km |", p.From, p.To, t, p.TargetMinutes, p.AcceptMinMinutes, p.AcceptMaxMinutes, (t/p.TargetMinutes-1)*100, mark, total)
		for c, k := range km {
			if k >= 0.5 {
				fmt.Printf(" %d:%.0fkm@%.0f", c, k, k/sec[c]*3600)
			}
		}
		fmt.Println()
	}
	slices.Sort(off)
	fmt.Printf("  median error %.1f%%, %d misses\n", off[len(off)/2]*100, misses)
}

func (g *graph) nearestOpen(lon, lat float64) int32 {
	best, bd := int32(0), math.Inf(1)
	for i := range g.lon {
		if d := metres(lon, lat, g.lon[i], g.lat[i]); d < bd && slices.ContainsFunc(g.adj[i], func(e int32) bool { return !g.edges[e].fixed }) {
			best, bd = int32(i), d
		}
	}
	return best
}
