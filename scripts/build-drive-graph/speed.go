package main

import "math"

// Free-running speed on rural roads in km/h, per country in the order of `countries`.
var rural = [][6]float64{
	motorway:     {118, 118, 110, 115, 118, 118},
	trunk:        {88, 85, 82, 85, 88, 85},
	primary:      {76, 74, 68, 66, 70, 70},
	secondary:    {68, 66, 60, 58, 64, 60},
	tertiary:     {56, 54, 50, 48, 52, 50},
	motorwayLink: {50, 50, 50, 50, 50, 50},
	link:         {40, 40, 40, 40, 40, 40},
	unclassified: {38, 36, 35, 33, 36, 35},
	residential:  {25, 25, 25, 25, 25, 25},
	service:      {15, 15, 15, 15, 15, 15},
	livingStreet: {8, 8, 8, 8, 8, 8},
	track:        {18, 18, 18, 18, 18, 18},
	ferry:        {15, 15, 15, 15, 15, 15},
}

var urban = map[uint8]float64{trunk: 50, primary: 38, secondary: 35, tertiary: 31, unclassified: 25}

// Metres of residential road in 3 x 3 cells from which a road without a limit counts as urban.
const builtUp = 2200

const (
	enterMain = 8.0 // seconds to turn into a higher road
	leaveMain = 4.0
	crossing  = 1.5 // per junction with another main road
)

func (w *way) speed(limit int16, country uint8, dense bool) float64 {
	v := rural[w.class][country]
	if w.class == service && w.long {
		v = 24
	}
	if limit <= 50 && limit > 0 || w.urban || (limit == 0 && dense) {
		if u, ok := urban[w.class]; ok {
			v = u
		}
	}
	if limit > 0 {
		f := 0.90
		if w.class == motorway {
			f = 0.92
		}
		v = math.Min(v, f*float64(limit))
	}
	if w.cap > 0 {
		v = math.Min(v, float64(w.cap))
	}
	return v
}

const curveWindow = 25.0 // metres before and after a point

// curveSpeed returns the highest speed at every point of a line, in km/h.
func curveSpeed(x, y, at []float64, out []float64) []float64 {
	out = out[:0]
	n := len(x)
	for i := range n {
		out = append(out, 999)
		if i == 0 || i == n-1 {
			continue
		}
		a, b := i-1, i+1
		for a > 0 && at[i]-at[a] < curveWindow {
			a--
		}
		for b < n-1 && at[b]-at[i] < curveWindow {
			b++
		}
		ax, ay := along(x, y, at, a, a+1, math.Max(at[a], at[i]-curveWindow))
		bx, by := along(x, y, at, b-1, b, math.Min(at[b], at[i]+curveWindow))
		d1, d2, d3 := math.Hypot(x[i]-ax, y[i]-ay), math.Hypot(bx-x[i], by-y[i]), math.Hypot(bx-ax, by-ay)
		area := math.Abs((x[i]-ax)*(by-ay) - (bx-ax)*(y[i]-ay))
		if area < 1e-6 || d1 < 3 || d2 < 3 {
			continue
		}
		r := d1 * d2 * math.Max(d3, 5) / (2 * area)
		out[i] = math.Max(18, 3.6*math.Sqrt(2.5*r))
	}
	return out
}

func along(x, y, at []float64, a, b int, d float64) (float64, float64) {
	l := at[b] - at[a]
	if l <= 0 {
		return x[a], y[a]
	}
	f := (d - at[a]) / l
	return x[a] + f*(x[b]-x[a]), y[a] + f*(y[b]-y[a])
}
