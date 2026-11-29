package relay

// entryOverhead is the size that the room counts for each entry, on top of its update.
const entryOverhead = 64

type logEntry struct {
	sender uint64 // connection id
	update []byte
}

// logStore is the ordered update log of one history. The room mutex guards it.
type logStore struct {
	base       []byte
	floor      uint64
	entries    []logEntry
	entryBytes int
}

func (l *logStore) head() uint64 { return l.floor + uint64(len(l.entries)) }

// size is the accounted size of the room: the base, each update, and entryOverhead for each entry.
func (l *logStore) size() int { return len(l.base) + l.entryBytes + entryOverhead*len(l.entries) }

func (l *logStore) append(sender uint64, update []byte) {
	l.entries = append(l.entries, logEntry{sender: sender, update: update})
	l.entryBytes += len(update)
}

func (l *logStore) at(index uint64) logEntry { return l.entries[index-l.floor] }

func (l *logStore) reset() { *l = logStore{} }

// sizeFrom returns the accounted size of the entries from index k to the head.
func (l *logStore) sizeFrom(k uint64) int {
	n := 0
	for _, e := range l.entries[k-l.floor:] {
		n += len(e.update) + entryOverhead
	}
	return n
}

// compact replaces the entries below k with a base state.
func (l *logStore) compact(k uint64, state []byte) {
	rest := append([]logEntry(nil), l.entries[k-l.floor:]...)
	l.base = state
	l.floor = k
	l.entries = rest
	l.entryBytes = 0
	for _, e := range rest {
		l.entryBytes += len(e.update)
	}
}
