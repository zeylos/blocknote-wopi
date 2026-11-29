package fileapi_test

import (
	"sync"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

// memStore is a trivial, concurrency-safe in-memory RoomStore. It keeps
// only the latest document per WOPISrc, unbounded, and it holds nothing
// across a restart. It exists for this package's tests only; production
// wires internal/room's Manager as RoomStore instead.
type memStore struct {
	mu        sync.RWMutex
	documents map[string]storedDocument
}

type storedDocument struct {
	data []byte
	meta fileapi.DocumentMeta
}

// newMemStore builds an empty memStore.
func newMemStore() *memStore {
	return &memStore{documents: make(map[string]storedDocument)}
}

// PutDocument stores a copy of data, so a caller reusing its buffer cannot
// mutate what memStore holds.
func (m *memStore) PutDocument(wopiSrc string, data []byte, meta fileapi.DocumentMeta) error {
	cp := make([]byte, len(data))
	copy(cp, data)

	m.mu.Lock()
	defer m.mu.Unlock()
	m.documents[wopiSrc] = storedDocument{data: cp, meta: meta}
	return nil
}

// meta returns the metadata that came with the last stored document.
func (m *memStore) meta(wopiSrc string) fileapi.DocumentMeta {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.documents[wopiSrc].meta
}

// GetDocument returns a copy of the stored document, so a caller mutating the
// result cannot corrupt what memStore holds.
func (m *memStore) GetDocument(wopiSrc string) ([]byte, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	s, ok := m.documents[wopiSrc]
	if !ok {
		return nil, false
	}
	cp := make([]byte, len(s.data))
	copy(cp, s.data)
	return cp, true
}
