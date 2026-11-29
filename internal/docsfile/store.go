package docsfile

import (
	"errors"
	"slices"
	"sync"
)

// ErrStoreFull is the error of Store.Add for an asset that would pass the byte budget.
var ErrStoreFull = errors.New("docsfile: the asset store is full")

// Store holds the assets of one room, by identifier. It has its own mutex, and
// it never calls out while it holds the mutex, so a caller can use it under any
// other lock. An asset is immutable, so a reader can keep the bytes that Get
// returns without a copy.
type Store struct {
	mu     sync.Mutex
	assets map[string]Asset
	bytes  int64
	loaded bool

	loadMu sync.Mutex
}

// NewStore builds an empty store that is not loaded yet.
func NewStore() *Store {
	return &Store{assets: map[string]Asset{}}
}

// Get returns the asset with the identifier id. It never returns a kept asset.
func (s *Store) Get(id string) (Asset, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.assets[id]
	return a, ok && !a.Kept
}

// Bytes returns the sum of the sizes of the assets.
func (s *Store) Bytes() int64 {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bytes
}

// Loaded tells if the store holds the assets of the host file.
func (s *Store) Loaded() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loaded
}

// Add puts an asset into the store. It reports existed when the store holds the
// identifier already. It returns ErrStoreFull, and stores nothing, when the sum
// of the sizes would pass budget.
func (s *Store) Add(a Asset, budget int64) (existed bool, err error) {
	_, existed, err = s.AddOrGet(a, budget)
	return existed, err
}

// AddOrGet is Add, and it returns the asset that the store holds for the identifier.
// When the store holds the identifier already, that asset keeps its own extension and type.
func (s *Store) AddOrGet(a Asset, budget int64) (stored Asset, existed bool, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.assets[a.ID]; ok {
		return old, true, nil
	}
	if s.bytes+int64(len(a.Data)) > budget {
		return Asset{}, false, ErrStoreFull
	}
	s.assets[a.ID] = a
	s.bytes += int64(len(a.Data))
	return a, false, nil
}

// ReplaceKept puts a on the kept asset with the same identifier. It does nothing, and returns false,
// when the store holds no kept asset with this identifier. The identifier gives the same size, so the byte count stays.
func (s *Store) ReplaceKept(a Asset) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.assets[a.ID]; !ok || !old.Kept || len(old.Data) != len(a.Data) {
		return false
	}
	s.assets[a.ID] = a
	return true
}

// Merge adds the assets that the store does not hold, and marks the store as loaded.
func (s *Store) Merge(assets []Asset) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, a := range assets {
		if _, ok := s.assets[a.ID]; !ok {
			s.assets[a.ID] = a
			s.bytes += int64(len(a.Data))
		}
	}
	s.loaded = true
}

// Reset drops each asset and the loaded mark: the next load fills the store again.
func (s *Store) Reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	clear(s.assets)
	s.bytes = 0
	s.loaded = false
}

// EnsureLoaded calls load, and merges its assets, when the store is not loaded.
// Calls of EnsureLoaded run one at a time, and a call that waits sees the result of the call before it.
// load runs while loadMu is held, but not mu, so Reset and Get do not wait for it.
func (s *Store) EnsureLoaded(load func() ([]Asset, error)) error {
	if s.Loaded() {
		return nil
	}
	s.loadMu.Lock()
	defer s.loadMu.Unlock()
	if s.Loaded() {
		return nil
	}
	assets, err := load()
	if err != nil {
		return err
	}
	s.Merge(assets)
	return nil
}

// Select returns the assets, kept ones included, whose identifier is in ids, sorted by identifier, and
// the identifiers that the store lacks, sorted. ok is false, and nothing else is
// returned, when the store is not loaded: it then holds no reliable set. The
// bytes are shared, not copied.
func (s *Store) Select(ids map[string]struct{}) (found []Asset, missing []string, ok bool) {
	s.mu.Lock()
	if !s.loaded {
		s.mu.Unlock()
		return nil, nil, false
	}
	out := make([]Asset, 0, len(ids))
	for id := range ids {
		if a, ok := s.assets[id]; ok {
			out = append(out, a)
		} else {
			missing = append(missing, id)
		}
	}
	s.mu.Unlock()
	slices.Sort(missing)
	slices.SortFunc(out, func(a, b Asset) int {
		switch {
		case a.ID < b.ID:
			return -1
		case a.ID > b.ID:
			return 1
		}
		return 0
	})
	return out, missing, true
}
