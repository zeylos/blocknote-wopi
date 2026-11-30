package peers

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"
	"sync/atomic"
)

// listSource gives the list of a static setting or of a peers file. The health probe then filters it.
type listSource struct {
	static  []string
	path    string
	self    string
	last    []string
	lastErr string
	// selfMissing is true while the last good list of the file does not hold self. Request goroutines read it.
	selfMissing atomic.Bool
	writable    bool
}

// ParseList parses the value of BLOCKNOTE_WOPI_PEERS. It returns the sorted peer URLs.
// An empty item, a duplicate, and an invalid URL are errors.
func ParseList(raw string) ([]string, error) {
	items := strings.Split(raw, ",")
	list := make([]string, 0, len(items))
	for i, item := range items {
		if strings.TrimSpace(item) == "" {
			return nil, fmt.Errorf("item %d is empty", i+1)
		}
		u, err := normalizePeerURL(item)
		if err != nil {
			return nil, fmt.Errorf("item %d (%q): %w", i+1, item, err)
		}
		if slices.Contains(list, u) {
			return nil, fmt.Errorf("item %d (%q) is a duplicate", i+1, item)
		}
		list = append(list, u)
	}
	slices.Sort(list)
	return list, nil
}

// ReadListFile reads a peers file of the file source: one peer URL for each line.
func ReadListFile(path string) ([]string, error) {
	return readListFile(path)
}

// NormalizeURL returns the normal form of the peer URL raw.
func NormalizeURL(raw string) (string, error) {
	return normalizePeerURL(raw)
}

func newStaticList(raw, self string) (*listSource, error) {
	list, err := ParseList(raw)
	if err != nil {
		return nil, fmt.Errorf("peers: invalid peer list: %w", err)
	}
	if !slices.Contains(list, self) {
		return nil, fmt.Errorf("peers: the peer list does not hold the self URL %q", self)
	}
	return &listSource{static: list, self: self}, nil
}

func newFileList(path, self string) (*listSource, error) {
	list, err := readListFile(path)
	if err != nil {
		return nil, fmt.Errorf("peers: read peers file %q: %w", path, err)
	}
	s := &listSource{path: path, self: self, last: list}
	s.noteSelf(slices.Contains(list, self))
	s.noteMode()
	return s, nil
}

// read returns the current list. A file that cannot be read keeps the last good list.
func (s *listSource) read() []string {
	if s.path == "" {
		return s.static
	}
	s.noteMode()
	list, err := readListFile(s.path)
	if err != nil {
		s.noteError(err.Error())
		return s.last
	}
	s.noteError("")
	s.last = list
	return list
}

func (s *listSource) noteError(msg string) {
	if msg != "" && msg != s.lastErr {
		slog.Warn("peers: peers file is not usable, keeping the last good list", "path", s.path, "error", msg)
	}
	s.lastErr = msg
}

func (s *listSource) noteSelf(listed bool) {
	if !listed && !s.selfMissing.Load() {
		slog.Error("peers: the peers file does not list this replica, so it owns no file", "path", s.path, "self", s.self)
	}
	s.selfMissing.Store(!listed)
}

func (s *listSource) noteMode() {
	info, err := os.Stat(s.path)
	writable := err == nil && info.Mode().Perm()&0o022 != 0
	if writable && !s.writable {
		slog.Warn("peers: group or others can write the peers file, and the file can redirect the traffic of the service",
			"path", s.path, "mode", info.Mode().Perm().String())
	}
	s.writable = writable
}

// pollList refreshes the peer snapshot from the list source, filtered by the health probe.
func (c *Cluster) pollList(ctx context.Context) {
	list := c.list.read()
	set, ok := c.health.filter(ctx, list)
	if !ok {
		return
	}
	if c.list.path == "" {
		c.publish(set)
		return
	}
	// The flag and the set change in the order that never makes this replica the owner of all files.
	if slices.Contains(list, c.list.self) {
		c.publish(set)
		c.list.noteSelf(true)
		return
	}
	c.list.noteSelf(false)
	c.publish(set)
}
