package main

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

var (
	seasons   []season
	seasonIDs = map[season]int16{}
	seasonMu  sync.Mutex
	months    = map[string]int{"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6, "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12}
	monthEnd  = []int{0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
	rangeRe   = regexp.MustCompile(`^([a-z]{3})(?:\s*(\d{1,2}))?\s*-\s*([a-z]{3})(?:\s*(\d{1,2}))?(?:\s+mo-su 00:00-24:00)?$`)
)

// seasonID returns the index of a season + 1.
func seasonID(s season) int16 {
	seasonMu.Lock()
	defer seasonMu.Unlock()
	if id, ok := seasonIDs[s]; ok {
		return id
	}
	seasons = append(seasons, s)
	seasonIDs[s] = int16(len(seasons))
	return int16(len(seasons))
}

func day(m, d int) string { return fmt.Sprintf("%02d-%02d", m, d) }

// parseRange reads "Nov-Apr" or "Nov 15-May 10".
func parseRange(s string) (from, until string, ok bool) {
	m := rangeRe.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil || months[m[1]] == 0 || months[m[3]] == 0 {
		return
	}
	d1, d2 := 1, monthEnd[months[m[3]]]
	if m[2] != "" {
		d1, _ = strconv.Atoi(m[2])
	}
	if m[4] != "" {
		d2, _ = strconv.Atoi(m[4])
	}
	return day(months[m[1]], d1), day(months[m[3]], d2), true
}

// seasonFromTags reads closures such as "no @ (Nov-May)". Other conditions are left out.
func seasonFromTags(t map[string]string) int16 {
	for _, k := range []string{"motorcar", "motor_vehicle", "vehicle", "access"} {
		v := strings.ToLower(t[k+":conditional"])
		value, cond, ok := strings.Cut(v, "@")
		if !ok || strings.TrimSpace(value) != "no" {
			continue
		}
		cond = strings.TrimSpace(cond)
		if strings.HasPrefix(cond, "(") {
			cond, _, _ = strings.Cut(cond[1:], ")")
		}
		parts := strings.Split(cond, ";")
		from, until, ok := parseRange(parts[0])
		if !ok {
			continue
		}
		if len(parts) > 1 && until == "12-31" {
			if f, u, ok := parseRange(parts[1]); ok && f == "01-01" {
				until = u
			}
		}
		// Only winter closures: others are mostly building sites and events
		if !includes(from, until, "01-15") || includes(from, until, "07-15") {
			continue
		}
		return seasonID(season{"", from, until})
	}
	return 0
}

func includes(from, until, day string) bool {
	if from <= until {
		return day >= from && day <= until
	}
	return day >= from || day <= until
}

type pass struct {
	Name  string  `json:"name"`
	Ref   string  `json:"osmRefHint"`
	Lat   float64 `json:"lat"`
	Lng   float64 `json:"lng"`
	From  string  `json:"closedFrom"`
	Until string  `json:"closedUntil"`
}

func loadPasses(path string) []pass {
	b, err := os.ReadFile(path)
	check(err)
	var f struct {
		ClosedPasses []pass `json:"closedPasses"`
	}
	check(json.Unmarshal(b, &f))
	return f.ClosedPasses
}
