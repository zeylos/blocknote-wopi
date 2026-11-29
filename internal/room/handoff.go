package room

import (
	"context"
	"errors"
	"time"
)

var errHandOffNotSaved = errors.New("room: the room is still dirty after the hand-off save")

// handOffPoll is how often HandOff retries to claim a room that a background pass holds.
const handOffPoll = 5 * time.Millisecond

// FileIDs returns the file ids of the rooms that the Manager holds.
func (m *Manager) FileIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	ids := make([]string, 0, len(m.byFileID))
	for id := range m.byFileID {
		ids = append(ids, id)
	}
	return ids
}

// SaveSize returns the size in bytes that a save of the room of a file sends to the host: the document and the
// assets, plus the host limit when the assets are not loaded. It returns 0 for a room that the Manager does not hold.
func (m *Manager) SaveSize(fileID string) int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.byFileID[fileID]
	if !ok || rs.packer == nil {
		return 0
	}
	size := int64(len(rs.document)) + rs.assets.Bytes()
	if !rs.assets.Loaded() {
		size += rs.packer.HostLimit()
	}
	return size
}

// HandOff gives the room of a file to another replica. It marks the room as handed off, so that the save
// loop, the flush at shutdown, and the close of the room never touch it again: they send no Unlock. Then it
// saves the document once with no close grace, when the room is dirty and not in conflict. The save sends
// the host version event itself. HandOff returns when the save ended or ctx ended. The caller must call
// DropHandedOff after it closed the sockets of the room.
func (m *Manager) HandOff(ctx context.Context, fileID string) error {
	m.mu.Lock()
	rs, ok := m.byFileID[fileID]
	if !ok {
		m.mu.Unlock()
		return nil
	}
	rs.handedOff = true
	m.mu.Unlock()

	for !m.tryEnterInFlight(rs) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(handOffPoll):
		}
	}

	m.mu.Lock()
	dirty := rs.dirty && !rs.conflict
	m.mu.Unlock()
	if !dirty {
		m.exitInFlight(rs)
		return nil
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		defer m.exitInFlight(rs)
		m.performSave(ctx, rs, m.clock.Now())
	}()
	select {
	case <-done:
	case <-ctx.Done():
		return ctx.Err()
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if rs.dirty {
		return errHandOffNotSaved
	}
	return nil
}

// DropHandedOff deletes the room of a file that HandOff marked. It sends no Unlock: the new owner sends the
// same lock value. The last save record of the file stays.
func (m *Manager) DropHandedOff(fileID string) {
	m.mu.Lock()
	rs, ok := m.byFileID[fileID]
	if !ok || !rs.handedOff {
		m.mu.Unlock()
		return
	}
	m.deleteRoomLocked(rs)
	m.mu.Unlock()
	m.roomDeleted(fileID)
}
