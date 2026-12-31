package main

/*
#cgo LDFLAGS: -ldeflate
#include <libdeflate.h>
*/
import "C"

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"
)

// The object is pinned by ETag: S3 answers 412 if the weekly file has been replaced.
const (
	planetURL  = "https://osm-pds.s3.amazonaws.com/planet-latest.osm.pbf"
	planetETag = `"85ae38b363b91ee47134a4ac31a93e94-5756"`
	planetSize = int64(96568245666)
	chunkSize  = int64(48 << 20)
	overRead   = int64(3 << 20)
)

var client = &http.Client{Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, MaxIdleConnsPerHost: 64, MaxConnsPerHost: 64}, Timeout: 5 * time.Minute}
var bytesIn atomic.Int64

func fetch(a, b int64) []byte { // [a,b)
	if b > planetSize {
		b = planetSize
	}
	buf := make([]byte, b-a)
	have := int64(0)
	for try := 0; ; try++ {
		err := func() error {
			req, _ := http.NewRequest("GET", planetURL, nil)
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", a+have, b-1))
			req.Header.Set("If-Match", planetETag)
			res, err := client.Do(req)
			if err != nil {
				return err
			}
			defer res.Body.Close()
			if res.StatusCode == 412 {
				fatal("the planet object was replaced (ETag changed); update planetETag and planetSize")
			}
			if res.StatusCode != 206 {
				return fmt.Errorf("status %d", res.StatusCode)
			}
			n, err := io.ReadFull(res.Body, buf[have:])
			have += int64(n)
			bytesIn.Add(int64(n))
			return err
		}()
		if err == nil {
			return buf
		}
		if try > 12 {
			fatal("fetch", a, err)
		}
		time.Sleep(time.Duration(try+1) * time.Second)
	}
}

func fatal(a ...any) { fmt.Fprintln(os.Stderr, a...); os.Exit(1) }

type rd struct {
	b []byte
	p int
}

func (r *rd) more() bool { return r.p < len(r.b) }
func (r *rd) u() uint64 {
	var v uint64
	for s := uint(0); ; s += 7 {
		c := r.b[r.p]
		r.p++
		v |= uint64(c&127) << s
		if c < 128 {
			return v
		}
	}
}
func (r *rd) s() int64 { v := r.u(); return int64(v>>1) ^ -int64(v&1) }
func (r *rd) bytes() []byte {
	n := int(r.u())
	r.p += n
	return r.b[r.p-n : r.p]
}
func (r *rd) skip(wt uint64) {
	switch wt {
	case 0:
		r.u()
	case 1:
		r.p += 8
	case 2:
		n := int(r.u())
		r.p += n
	case 5:
		r.p += 4
	default:
		panic("wire type")
	}
}

var marker = []byte("\x0a\x07OSMData")

// blobAt parses a BlobHeader at p; returns start of the blob and its size.
func blobAt(b []byte, p int) (int, int, bool) {
	if p+4 > len(b) {
		return 0, 0, false
	}
	l := int(binary.BigEndian.Uint32(b[p:]))
	if l < 11 || l > 64 || p+4+l > len(b) || !bytes.Equal(b[p+4:p+13], marker) {
		return 0, 0, false
	}
	r := rd{b[p+4 : p+4+l], 9}
	if r.b[r.p] != 0x18 {
		return 0, 0, false
	}
	r.p++
	size := int(r.u())
	if r.p != l || size > 32<<20 {
		return 0, 0, false
	}
	return p + 4 + l, size, true
}
func syncAt(b []byte, from int) int {
	for i := from; ; {
		j := bytes.Index(b[i:], marker)
		if j < 0 {
			return -1
		}
		i += j
		if i >= 4 {
			if _, _, ok := blobAt(b, i-4); ok {
				return i - 4
			}
		}
		i++
	}
}

type inflater struct {
	d   *C.struct_libdeflate_decompressor
	out []byte
}

func newInflater() *inflater { return &inflater{d: C.libdeflate_alloc_decompressor()} }
func (z *inflater) blob(b []byte) []byte {
	r := rd{b, 0}
	var data []byte
	raw := 0
	for r.more() {
		k := r.u()
		switch k >> 3 {
		case 1:
			return r.bytes()
		case 2:
			raw = int(r.u())
		case 3:
			data = r.bytes()
		default:
			panic("blob compression not supported")
		}
	}
	if cap(z.out) < raw {
		z.out = make([]byte, raw+raw/4)
	}
	z.out = z.out[:raw]
	if rc := C.libdeflate_zlib_decompress(z.d, unsafe.Pointer(&data[0]), C.size_t(len(data)), unsafe.Pointer(&z.out[0]), C.size_t(raw), nil); rc != 0 {
		panic(fmt.Sprint("inflate ", rc))
	}
	return z.out
}

type block struct {
	strs   [][]byte
	groups [][]byte
}

func parseBlock(b []byte, bl *block) {
	bl.strs, bl.groups = bl.strs[:0], bl.groups[:0]
	r := rd{b, 0}
	for r.more() {
		k := r.u()
		switch k >> 3 {
		case 1:
			s := rd{r.bytes(), 0}
			for s.more() {
				s.u()
				bl.strs = append(bl.strs, s.bytes())
			}
		case 2:
			bl.groups = append(bl.groups, r.bytes())
		case 17:
			if r.u() != 100 {
				panic("granularity")
			}
		case 19, 20:
			if r.u() != 0 {
				panic("offset")
			}
		default:
			r.skip(k & 7)
		}
	}
}

type chunk struct {
	n           int
	base        int64
	data        []byte
	first, next int64 // file offsets of the first blob and of the first blob after the chunk
	out         any
}

// scan runs work over all blobs whose header starts in [from,to), and emit in file order.
func scan(from, to int64, downloads, workers int, newWork func() func(c *chunk, blocks func(func(*block))) any, emit func(any)) {
	total := int((to - from + chunkSize - 1) / chunkSize)
	jobs := make(chan int)
	fetched := make(chan *chunk, 2)
	done := make(chan *chunk, 4)
	window := make(chan struct{}, downloads+workers+24) // bounds chunks in flight
	go func() {
		for i := 0; i < total; i++ {
			window <- struct{}{}
			jobs <- i
		}
		close(jobs)
	}()
	var wg sync.WaitGroup
	for i := 0; i < downloads; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := range jobs {
				a := from + int64(n)*chunkSize
				b := min(a+chunkSize, to)
				fetched <- &chunk{n: n, base: a, data: fetch(a, b+overRead)}
			}
		}()
	}
	go func() { wg.Wait(); close(fetched) }()
	var ww sync.WaitGroup
	for i := 0; i < workers; i++ {
		ww.Add(1)
		go func() {
			defer ww.Done()
			z := newInflater()
			work := newWork()
			var bl block
			for c := range fetched {
				end := int(min(c.base+chunkSize, to) - c.base)
				p := syncAt(c.data, 0)
				if p < 0 {
					fatal("no blob found", c.base)
				}
				c.first = c.base + int64(p)
				c.out = work(c, func(f func(*block)) {
					for p < end {
						st, size, ok := blobAt(c.data, p)
						if !ok {
							if c.base+int64(len(c.data)) == planetSize && p == len(c.data) {
								break
							}
							// header cut off by the end of the buffer, or damage
							c.data = append(c.data, fetch(c.base+int64(len(c.data)), c.base+int64(len(c.data))+1<<20)...)
							if st, size, ok = blobAt(c.data, p); !ok {
								fatal("bad blob header at", c.base+int64(p))
							}
						}
						if st+size > len(c.data) {
							h := c.base + int64(len(c.data))
							c.data = append(c.data, fetch(h, h+int64(st+size-len(c.data)))...)
						}
						parseBlock(z.blob(c.data[st:st+size]), &bl)
						f(&bl)
						p = st + size
					}
				})
				c.next = c.base + int64(p)
				c.data = nil
				done <- c
			}
		}()
	}
	go func() { ww.Wait(); close(done) }()
	wait := map[int]*chunk{}
	want, prev := 0, int64(-1)
	t0, last := time.Now(), time.Now()
	for c := range done {
		wait[c.n] = c
		for c := wait[want]; c != nil; c = wait[want] {
			if prev >= 0 && c.first != prev {
				fatal("gap between chunks", prev, c.first)
			}
			prev = c.next
			emit(c.out)
			delete(wait, want)
			want++
			<-window
		}
		if time.Since(last) > 20*time.Second {
			last = time.Now()
			fmt.Fprintf(os.Stderr, "%d/%d chunks, %.0f MB/s\n", want, total, float64(bytesIn.Load())/1e6/time.Since(t0).Seconds())
		}
	}
	if want != total {
		fatal("missing chunks")
	}
	fmt.Fprintf(os.Stderr, "scan done: %d chunks in %.0fs\n", total, time.Since(t0).Seconds())
}

// groupKind of the first blob at or after off: 2 dense nodes, 3 ways, 4 relations.
func groupKind(off int64, z *inflater) (int64, int) {
	b := fetch(off, off+8<<20)
	p := syncAt(b, 0)
	if p < 0 {
		return planetSize, 5
	}
	st, size, _ := blobAt(b, p)
	if st+size > len(b) {
		b = append(b, fetch(off+int64(len(b)), off+int64(st+size))...)
	}
	var bl block
	parseBlock(z.blob(b[st:st+size]), &bl)
	return off + int64(p), int(bl.groups[0][0] >> 3)
}

// boundary finds the offset of the first blob whose kind is >= kind.
func boundary(kind int) int64 {
	z := newInflater()
	lo, hi := int64(0), planetSize // first blob at/after lo is < kind; at/after hi is >= kind
	for hi-lo > 1 {
		mid := (lo + hi) / 2
		at, k := groupKind(mid, z)
		if k >= kind {
			hi = mid
			if at == mid {
				// exact start; keep narrowing below
			}
		} else {
			lo = at
			if lo < mid {
				lo = mid
			}
		}
		if hi-lo < 4096 {
			at, _ := groupKind(hi, z)
			return at
		}
	}
	return hi
}
