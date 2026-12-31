// Builds the trail network of the Alps in public/trails and src/data/trail-tiles-index.json from
// the OpenStreetMap lists of scripts/osm-extract, the parking places and AWS terrain tiles.
//
// Usage: go run . -data <folder with trails.ndjson ...> -trailheads <trailheads.ndjson> -dem <cache folder>
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"runtime"
	"runtime/debug"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

var started = time.Now()

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "%6.1fs "+format+"\n", append([]any{time.Since(started).Seconds()}, args...)...)
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func sortFloats(xs []float64) { slices.Sort(xs) }

func parallel(n, chunk int, fn func(i int)) {
	var next atomic.Int64
	var wg sync.WaitGroup
	for range runtime.NumCPU() {
		wg.Go(func() {
			for {
				from := int(next.Add(int64(chunk))) - chunk
				if from >= n {
					return
				}
				for i := from; i < min(n, from+chunk); i++ {
					fn(i)
				}
			}
		})
	}
	wg.Wait()
}

// glacierCell is a cell of about 25 m.
func glacierCell(wx, wy float64) pos { return pos{int32(wx * (1 << 20)), int32(wy * (1 << 20))} }

func loadGlaciers(path string) map[pos]bool {
	cells := map[pos]bool{}
	var mu sync.Mutex
	eachLine(path, func(_ int, line []byte) {
		var g struct {
			Outer, Inner json.RawMessage
		}
		check(json.Unmarshal(line, &g))
		var rings [][][2]float64
		for _, raw := range []json.RawMessage{g.Outer, g.Inner} {
			var many [][]int32
			if json.Unmarshal(raw, &many) != nil {
				many = [][]int32{nil}
				check(json.Unmarshal(raw, &many[0]))
			}
			for _, c := range many {
				ring := make([][2]float64, len(c)/2)
				for i := range ring {
					ring[i][0], ring[i][1] = lngLatToWorld(float64(c[2*i])/1e7, float64(c[2*i+1])/1e7)
				}
				if len(ring) > 2 {
					rings = append(rings, ring)
				}
			}
		}
		if len(rings) == 0 {
			return
		}
		lo, hi := [2]float64{1, 1}, [2]float64{}
		for _, p := range rings[0] {
			lo, hi = [2]float64{min(lo[0], p[0]), min(lo[1], p[1])}, [2]float64{max(hi[0], p[0]), max(hi[1], p[1])}
		}
		const d = 1.0 / (1 << 20)
		c := glacierCell(lo[0], lo[1])
		mu.Lock()
		defer mu.Unlock()
		fillRings(rings, float64(c.x)*d, float64(c.y)*d, d, d, int((hi[0]-lo[0])/d)+2, int((hi[1]-lo[1])/d)+2,
			func(x, y int) { cells[pos{c.x + int32(x), c.y + int32(y)}] = true })
	})
	return cells
}

func main() {
	repo := flag.String("repo", "../..", "repository folder")
	data := flag.String("data", "", "folder with the lists from scripts/osm-extract")
	headsFile := flag.String("trailheads", "", "parking places")
	demDir := flag.String("dem", "", "folder for terrain tiles")
	flag.Parse()
	debug.SetGCPercent(40)

	reg := loadRegion(*repo + "/src/data/eaws-alps-regions.json")
	tiles := demTiles(reg)
	downloadDem(*demDir, tiles)

	n := loadNetwork(*data, reg)
	n.joinGaps()
	heads := loadTrailheads(*headsFile, reg)
	goals := loadGoals(*data, reg)
	fixed, goalNodes := attach(n, heads, goals)
	structures := map[[2]int32]bool{}
	for _, w := range n.ways {
		for i := 1; w.structure && i < len(w.nodes); i++ {
			structures[[2]int32{min(w.nodes[i-1], w.nodes[i]), max(w.nodes[i-1], w.nodes[i])}] = true
		}
	}

	g := n.cut(fixed, goalNodes)
	n.ways = nil
	g.thinBigRoads(500)
	g.contract()
	g.report("merged")
	for range 3 {
		g.prune(func(e *edge) bool {
			switch e.attr.kind() {
			case kRoad, kBigRoad, kPiste:
				return true
			case kTrack:
				return e.len < 600
			case kPath:
				return e.len < 100
			}
			return false
		})
		g.contract()
	}
	g.dropIslands(1000)
	g.report("pruned")
	markReach(g, goals)

	d := loadDem(*demDir, tiles)
	for _, p := range goals {
		if p.kind != gPeak || p.ele == 0 {
			continue
		}
		x, y := lngLatToWorld(p.lon, p.lat)
		if lift := p.ele - d.at(x, y); math.Abs(lift) < 120 {
			c := liftCell(x, y)
			d.summits[c] = append(d.summits[c], summit{x, y, lift})
		}
	}
	for i := range goals {
		if p := &goals[i]; p.ele == 0 {
			p.ele = max(0, d.at(lngLatToWorld(p.lon, p.lat)))
		}
	}
	logf("terrain loaded")
	writeTiles(*repo, g, d, loadGlaciers(*data+"/glaciers.ndjson"), structures, heads, goals)
	goals = slices.DeleteFunc(goals, func(p goal) bool { return p.reach == 2 && !(p.wikidata && p.kind == gPeak) })
	nameRegions(*data, reg, goals)
	writeGoals(*repo, goals)
	var used syscall.Rusage
	check(syscall.Getrusage(syscall.RUSAGE_SELF, &used))
	logf("most memory: %.1f GB", float64(used.Maxrss)/1e6)
}
