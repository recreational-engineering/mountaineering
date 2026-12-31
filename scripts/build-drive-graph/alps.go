package main

import (
	"encoding/json"
	"math"
	"os"
)

var countries = []string{"DE", "AT", "CH", "IT", "FR", "SI"}

type region struct {
	country uint8
	bbox    [4]float64
	polys   [][][][2]float64
}

// alps holds the avalanche warning regions, which also say in which country a road is.
type alps struct {
	regions []region
	g       grid
	country []uint8 // of the nearest region
	dist    []uint8 // cells to the nearest region, 0 = inside
}

func loadAlps(path string) *alps {
	b, err := os.ReadFile(path)
	check(err)
	var f struct {
		Features []struct {
			Properties struct {
				ID   string     `json:"id"`
				BBox [4]float64 `json:"bbox"`
			} `json:"properties"`
			Geometry struct {
				Coordinates [][][][2]float64 `json:"coordinates"`
			} `json:"geometry"`
		} `json:"features"`
	}
	check(json.Unmarshal(b, &f))
	a := &alps{g: newGrid(0.01)}
	for _, x := range f.Features {
		r := region{bbox: x.Properties.BBox, polys: x.Geometry.Coordinates}
		for i, c := range countries {
			if x.Properties.ID[:2] == c {
				r.country = uint8(i)
			}
		}
		if x.Properties.ID[:2] == "LI" {
			r.country = 2
		}
		a.regions = append(a.regions, r)
	}
	n := a.g.w * a.g.h
	a.country, a.dist = make([]uint8, n), make([]uint8, n)
	var queue []int
	for i := range n {
		a.dist[i] = 255
		lon, lat := west+(float64(i%a.g.w)+.5)*a.g.cell, south+(float64(i/a.g.w)+.5)*a.g.cell
		if r := a.region(lon, lat); r >= 0 {
			a.country[i], a.dist[i] = a.regions[r].country, 0
			queue = append(queue, i)
		}
	}
	for len(queue) > 0 {
		i := queue[0]
		queue = queue[1:]
		x, y := i%a.g.w, i/a.g.w
		for _, d := range [][2]int{{1, 0}, {-1, 0}, {0, 1}, {0, -1}} {
			nx, ny := x+d[0], y+d[1]
			if nx < 0 || ny < 0 || nx >= a.g.w || ny >= a.g.h {
				continue
			}
			j := ny*a.g.w + nx
			if a.dist[j] == 255 {
				a.dist[j] = min(a.dist[i]+1, 254)
				a.country[j] = a.country[i]
				queue = append(queue, j)
			}
		}
	}
	return a
}

// region returns the index of the region at a point, or -1.
func (a *alps) region(lon, lat float64) int {
	for i, r := range a.regions {
		if lon < r.bbox[0] || lat < r.bbox[1] || lon > r.bbox[2] || lat > r.bbox[3] {
			continue
		}
		for _, p := range r.polys {
			if inRing(p[0], lon, lat) {
				hole := false
				for _, h := range p[1:] {
					hole = hole || inRing(h, lon, lat)
				}
				if !hole {
					return i
				}
			}
		}
	}
	return -1
}

func inRing(r [][2]float64, x, y float64) bool {
	in := false
	for i, j := 0, len(r)-1; i < len(r); j, i = i, i+1 {
		if (r[i][1] > y) != (r[j][1] > y) && x < (r[j][0]-r[i][0])*(y-r[i][1])/(r[j][1]-r[i][1])+r[i][0] {
			in = !in
		}
	}
	return in
}

// near is true inside the regions and up to about 3 km around them.
func (a *alps) near(lon, lat float64) bool { return a.dist[a.g.at(lon, lat)] <= 3 }

func (a *alps) countryAt(lon, lat float64) uint8 { return a.country[a.g.at(lon, lat)] }

// distKm is the rough distance to the regions.
func (a *alps) distKm(lon, lat float64) float64 {
	return math.Max(0, float64(a.dist[a.g.at(lon, lat)])) * 0.95
}
