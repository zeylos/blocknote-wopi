package peers

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sort"
	"strings"
)

// readFileOnce refreshes the peer snapshot from the test peers file. On a read or
// parse error it keeps the previous snapshot and logs one warning.
func (c *Cluster) readFileOnce() {
	peersList, err := readPeersFile(c.peersFile)
	if err != nil {
		slog.Warn("peers: peers file is not usable, keeping previous peer snapshot", "path", c.peersFile, "error", err)
		return
	}
	c.publish(peersList)
}

// readPeersFile reads the test peers file: one peer for each line, "host:port" or an http URL.
func readPeersFile(path string) ([]string, error) {
	return readFileWith(path, true)
}

// readListFile reads a peers file in which each line is a peer URL.
func readListFile(path string) ([]string, error) {
	list, err := readFileWith(path, false)
	if err == nil && len(list) == 0 {
		return nil, errors.New("the file holds no peer entry")
	}
	return list, err
}

func readFileWith(path string, allowBare bool) ([]string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return parsePeerLines(string(raw), allowBare)
}

// parsePeerLines returns the sorted peer URLs of text with no duplicate. A line with no scheme is a
// "host:port" when allowBare is set.
func parsePeerLines(text string, allowBare bool) ([]string, error) {
	seen := map[string]struct{}{}
	peersList := []string{}
	for i, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if allowBare && !strings.Contains(line, "://") {
			line = "http://" + line
		}
		u, err := normalizePeerURL(line)
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", i+1, err)
		}
		if _, ok := seen[u]; !ok {
			seen[u] = struct{}{}
			peersList = append(peersList, u)
		}
	}
	sort.Strings(peersList)
	return peersList, nil
}
