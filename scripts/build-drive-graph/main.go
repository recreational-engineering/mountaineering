// Builds the road graph for drive times and the list of trailheads from OpenStreetMap data.
// The input comes from scripts/osm-extract. See the README for the commands.
package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

var (
	data    = flag.String("data", "", "folder with the output of scripts/osm-extract (roads.ndjson and others)")
	heads   = flag.String("trailheads", "", "trailheads to write, by default trailheads.ndjson next to that folder")
	repo    = flag.String("repo", "../..", "root of the app")
	started = time.Now()
)

func step(name string) { fmt.Printf("%5.0fs %s\n", time.Since(started).Seconds(), name) }

func main() {
	flag.Parse()
	if *data == "" {
		flag.Usage()
		os.Exit(2)
	}
	if *heads == "" {
		*heads = filepath.Join(*data, "..", "trailheads.ndjson")
	}
	// Reference drives and closed passes, which the tests of the app use too
	refs := *repo + "/src/__tests__/fixtures/drive-reference.json"
	al := loadAlps(*repo + "/src/data/eaws-alps-regions.json")
	ways, built := loadRoads(*data+"/roads.ndjson", *data+"/trails.ndjson", al)
	step(fmt.Sprint("roads ", len(ways)))
	g := buildGraph(ways, built, al)
	step(fmt.Sprint("edges ", len(g.edges), " nodes ", len(g.lon)))
	g.keepConnected()
	g.compact()
	step(fmt.Sprint("connected edges ", len(g.edges), " nodes ", len(g.lon)))
	g.slowThroughRoads()
	ts := findTrailheads(g, *data)
	writeTrailheads(ts, *heads)
	step("trailheads written")

	keep := g.splitEdges(ts)
	g.selectRoads(ts)
	g.keepConnected()
	step("roads selected")
	g.closePasses(loadPasses(refs), *data)
	g.contract(keep)
	for range 6 {
		g.mergeClose(keep)
		g.pruneDeadEnds(keep)
		g.contract(keep)
	}
	g.compact()
	step(fmt.Sprint("contracted edges ", len(g.edges), " nodes ", len(g.lon)))
	check(os.MkdirAll(*repo+"/public/drive", 0o755))
	g.write(*repo + "/public/drive/roads.bin")
	g.compare(refs)
	step("done")
}
