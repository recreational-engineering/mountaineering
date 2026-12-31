package main

import (
	"encoding/json"
	"math"
	"os"
)

// The Alps as a grid of small cells: the EAWS warning regions and about 2 km around them.
const (
	cellDeg          = 0.005
	regW, regS       = 4.9, 43.7
	regCols, regRows = 2360, 940
)

type region struct{ in []bool }

func (r *region) has(lon, lat float64) bool {
	x, y := int((lon-regW)/cellDeg), int((lat-regS)/cellDeg)
	return lon >= regW && lat >= regS && x < regCols && y < regRows && r.in[y*regCols+x]
}

func loadRegion(path string) *region {
	var fc struct {
		Features []struct {
			Geometry struct {
				Type        string
				Coordinates json.RawMessage
			}
		}
	}
	data, err := os.ReadFile(path)
	check(err)
	check(json.Unmarshal(data, &fc))
	core := make([]bool, regCols*regRows)
	for _, f := range fc.Features {
		var polys [][][][2]float64
		if f.Geometry.Type == "Polygon" {
			var p [][][2]float64
			check(json.Unmarshal(f.Geometry.Coordinates, &p))
			polys = append(polys, p)
		} else {
			check(json.Unmarshal(f.Geometry.Coordinates, &polys))
		}
		for _, p := range polys {
			fillRings(p, regW, regS, cellDeg, cellDeg, regCols, regRows, func(x, y int) { core[y*regCols+x] = true })
		}
	}
	const marginM = 2000
	ry := int(math.Ceil(marginM / 111320 / cellDeg))
	r := &region{in: make([]bool, len(core))}
	for y := 0; y < regRows; y++ {
		mLon := 111320 * math.Cos((regS+float64(y)*cellDeg)*math.Pi/180) * cellDeg
		rx := int(math.Ceil(marginM / mLon))
		for x := 0; x < regCols; x++ {
			if !core[y*regCols+x] {
				continue
			}
			// Inner cells need no margin
			if x > 0 && y > 0 && x < regCols-1 && y < regRows-1 && core[y*regCols+x-1] && core[y*regCols+x+1] && core[(y-1)*regCols+x] && core[(y+1)*regCols+x] {
				r.in[y*regCols+x] = true
				continue
			}
			for dy := -ry; dy <= ry; dy++ {
				for dx := -rx; dx <= rx; dx++ {
					if math.Hypot(float64(dx)*mLon, float64(dy)*cellDeg*111320) > marginM+200 {
						continue
					}
					if X, Y := x+dx, y+dy; X >= 0 && Y >= 0 && X < regCols && Y < regRows {
						r.in[Y*regCols+X] = true
					}
				}
			}
		}
	}
	return r
}

// fillRings calls fn for every grid cell whose middle lies inside the rings (even-odd rule).
func fillRings(rings [][][2]float64, x0, y0, dx, dy float64, cols, rows int, fn func(x, y int)) {
	lo, hi := math.Inf(1), math.Inf(-1)
	for _, r := range rings {
		for _, p := range r {
			lo, hi = min(lo, p[1]), max(hi, p[1])
		}
	}
	for y := max(0, int((lo-y0)/dy)-1); y < rows && y0+float64(y)*dy <= hi; y++ {
		cy := y0 + (float64(y)+0.5)*dy
		var xs []float64
		for _, r := range rings {
			for i := range r {
				a, b := r[i], r[(i+1)%len(r)]
				if (a[1] > cy) != (b[1] > cy) {
					xs = append(xs, a[0]+(cy-a[1])/(b[1]-a[1])*(b[0]-a[0]))
				}
			}
		}
		sortFloats(xs)
		for i := 0; i+1 < len(xs); i += 2 {
			for x := max(0, int(math.Ceil((xs[i]-x0)/dx-0.5))); x < cols && x0+(float64(x)+0.5)*dx <= xs[i+1]; x++ {
				fn(x, y)
			}
		}
	}
}
