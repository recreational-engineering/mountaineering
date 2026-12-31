package main

import (
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"io"
	"math"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

const demZ = 12
const demSize = 256

// Terrain heights in quarter metres, smoothed over the neighbouring pixels.
type dem struct {
	x0, y0, cols, rows int
	tiles              [][]int16
	summits            map[[2]int32][]summit
}

// summit lifts the terrain around a peak to its surveyed height, which the grid of about 26 m misses.
type summit struct{ x, y, lift float64 }

func lngLatToWorld(lon, lat float64) (float64, float64) {
	s := math.Sin(lat * math.Pi / 180)
	return (lon + 180) / 360, 0.5 - math.Log((1+s)/(1-s))/(4*math.Pi)
}

func worldToLngLat(x, y float64) (float64, float64) {
	return x*360 - 180, math.Atan(math.Sinh(math.Pi*(1-2*y))) * 180 / math.Pi
}

func demTiles(r *region) [][2]int {
	set := map[[2]int]bool{}
	for y := 0; y < regRows; y++ {
		for x := 0; x < regCols; x++ {
			if !r.in[y*regCols+x] {
				continue
			}
			for _, d := range [4][2]float64{{0, 0}, {1, 0}, {0, 1}, {1, 1}} {
				wx, wy := lngLatToWorld(regW+(float64(x)+d[0])*cellDeg, regS+(float64(y)+d[1])*cellDeg)
				set[[2]int{int(wx * (1 << demZ)), int(wy * (1 << demZ))}] = true
			}
		}
	}
	var out [][2]int
	for t := range set {
		out = append(out, t)
	}
	return out
}

func demPath(dir string, t [2]int) string {
	return fmt.Sprintf("%s/%d-%d-%d.png", dir, demZ, t[0], t[1])
}

func downloadDem(dir string, tiles [][2]int) {
	check(os.MkdirAll(dir, 0o755))
	client := &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, MaxIdleConnsPerHost: 48}}
	var next, got atomic.Int64
	var wg sync.WaitGroup
	for range 48 {
		wg.Go(func() {
			for {
				i := int(next.Add(1)) - 1
				if i >= len(tiles) {
					return
				}
				path := demPath(dir, tiles[i])
				if _, err := os.Stat(path); err == nil {
					continue
				}
				url := fmt.Sprintf("https://s3.amazonaws.com/elevation-tiles-prod/terrarium/%d/%d/%d.png", demZ, tiles[i][0], tiles[i][1])
				for try := 1; ; try++ {
					body, err := fetch(client, url)
					if err == nil {
						check(os.WriteFile(path+".part", body, 0o644))
						check(os.Rename(path+".part", path))
						got.Add(1)
						break
					}
					if try == 6 {
						panic(err)
					}
					time.Sleep(time.Duration(try) * time.Second)
				}
			}
		})
	}
	wg.Wait()
	logf("terrain: %d tiles, %d downloaded", len(tiles), got.Load())
}

func fetch(client *http.Client, url string) ([]byte, error) {
	res, err := client.Get(url)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("%s: %s", url, res.Status)
	}
	return io.ReadAll(res.Body)
}

func loadDem(dir string, tiles [][2]int) *dem {
	d := &dem{x0: 1 << 30, y0: 1 << 30, summits: map[[2]int32][]summit{}}
	x1, y1 := 0, 0
	for _, t := range tiles {
		d.x0, d.y0, x1, y1 = min(d.x0, t[0]), min(d.y0, t[1]), max(x1, t[0]), max(y1, t[1])
	}
	d.cols, d.rows = x1-d.x0+1, y1-d.y0+1
	d.tiles = make([][]int16, d.cols*d.rows)
	parallel(len(tiles), 1, func(i int) {
		f, err := os.Open(demPath(dir, tiles[i]))
		check(err)
		defer f.Close()
		img, err := png.Decode(f)
		check(err)
		rgba := image.NewNRGBA(image.Rect(0, 0, demSize, demSize))
		draw.Draw(rgba, rgba.Rect, img, img.Bounds().Min, draw.Src)
		h := make([]int16, demSize*demSize)
		for p := range h {
			q := rgba.Pix[p*4:]
			h[p] = int16(math.Round((float64(q[0])*256 + float64(q[1]) + float64(q[2])/256 - 32768) * 4))
		}
		d.tiles[(tiles[i][1]-d.y0)*d.cols+tiles[i][0]-d.x0] = h
	})
	return d
}

func (d *dem) pixel(x, y int) (float64, bool) {
	tx, ty := x/demSize-d.x0, y/demSize-d.y0
	if tx < 0 || ty < 0 || tx >= d.cols || ty >= d.rows {
		return 0, false
	}
	t := d.tiles[ty*d.cols+tx]
	if t == nil {
		return 0, false
	}
	return float64(t[(y%demSize)*demSize+x%demSize]) / 4, true
}

// at gives the height in metres at a place in world units (0..1).
func (d *dem) at(wx, wy float64) float64 {
	px, py := wx*(1<<demZ)*demSize-0.5, wy*(1<<demZ)*demSize-0.5
	ix, iy := int(px), int(py)
	fx, fy := px-float64(ix), py-float64(iy)
	sum, weight := 0.0, 0.0
	for dy := range 2 {
		for dx := range 2 {
			w := (1 - math.Abs(float64(dx)-fx)) * (1 - math.Abs(float64(dy)-fy))
			if h, ok := d.pixel(ix+dx, iy+dy); ok {
				sum += h * w
				weight += w
			}
		}
	}
	if weight == 0 {
		return 0
	}
	return sum/weight + d.lift(wx, wy)
}

const liftRadiusM = 120

func liftCell(wx, wy float64) [2]int32 { return [2]int32{int32(wx * (1 << 17)), int32(wy * (1 << 17))} }

func (d *dem) lift(wx, wy float64) float64 {
	c := liftCell(wx, wy)
	best := 0.0
	for dy := int32(-1); dy <= 1; dy++ {
		for dx := int32(-1); dx <= 1; dx++ {
			for _, s := range d.summits[[2]int32{c[0] + dx, c[1] + dy}] {
				if f := 1 - math.Hypot(wx-s.x, wy-s.y)*worldM(wy)/liftRadiusM; f > 0 && math.Abs(f*s.lift) > math.Abs(best) {
					best = f * s.lift
				}
			}
		}
	}
	return best
}

// worldM is the length of one world unit in metres.
func worldM(wy float64) float64 {
	return 40075016.686 / math.Cosh(math.Pi*(1-2*wy))
}
