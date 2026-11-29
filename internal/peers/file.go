package peers

import (
	"fmt"
	"log/slog"
	"os"
	"sort"
	"strings"
)

// readFileOnce refreshes the peer snapshot from the peers file. On a read or
// parse error it keeps the previous snapshot and logs one warning.
func (c *Cluster) readFileOnce() {
	peersList, err := readPeersFile(c.peersFile)
	if err != nil {
		slog.Warn("peers: peers file is not usable, keeping previous peer snapshot", "path", c.peersFile, "error", err)
		return
	}
	c.publish(peersList)
}

// readPeersFile reads one peer for each line: "host:port" or an http(s) URL.
// It returns the sorted peer URLs with no duplicate.
func readPeersFile(path string) ([]string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	seen := map[string]struct{}{}
	peersList := []string{}
	for i, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if !strings.Contains(line, "://") {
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
