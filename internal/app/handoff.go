package app

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/relay"
	"github.com/zeylos/blocknote-wopi/internal/room"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

const (
	// closeRoomMoved is the close code that tells a page to reconnect: another replica owns the file.
	closeRoomMoved = 4421
	// handOffMinTimeout is the least time that the save of one room has before a handoff. A room
	// with more bytes gets the transfer time of its size.
	handOffMinTimeout = 25 * time.Second
	// handOffParallel is the most rooms that one handoff batch moves at the same time.
	handOffParallel = 8
)

// handOff moves the rooms of this replica to their new owners after a confirmed change of the peer set.
// The batches run one after the other. stop ends them for the shutdown.
type handOff struct {
	rel     *relay.Relay
	rooms   *room.Manager
	owns    func(fileID string) bool
	timeout time.Duration

	mu      sync.Mutex
	stopped bool
	wg      sync.WaitGroup
	batch   sync.Mutex
}

// changed runs on the poll goroutine of the cluster. It restarts the restore window and starts a batch.
func (h *handOff) changed() {
	h.rel.RestartRestoreWindow()
	h.mu.Lock()
	if h.stopped {
		h.mu.Unlock()
		return
	}
	h.wg.Add(1)
	h.mu.Unlock()
	go func() {
		defer h.wg.Done()
		h.run()
	}()
}

// stop refuses new batches and waits until the batches in progress end, or until ctx ends.
func (h *handOff) stop(ctx context.Context) {
	h.mu.Lock()
	h.stopped = true
	h.mu.Unlock()
	done := make(chan struct{})
	go func() { h.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// sweep runs on the poll goroutine at each poll that gives the confirmed set again. A room that this replica
// holds and does not own, for example one that a page opened while a DNS flap hid a replica, has no
// change of the set to move it. sweep moves it. It makes no host call when the replica holds no such room,
// and it skips a poll while a batch runs.
func (h *handOff) sweep() {
	if !h.holdsStrayRoom() {
		return
	}
	h.mu.Lock()
	if h.stopped {
		h.mu.Unlock()
		return
	}
	h.wg.Add(1)
	h.mu.Unlock()
	go func() {
		defer h.wg.Done()
		if !h.batch.TryLock() {
			return
		}
		defer h.batch.Unlock()
		h.runLocked()
	}()
}

func (h *handOff) holdsStrayRoom() bool {
	for _, id := range h.rel.RoomIDs() {
		if !h.owns(id) {
			return true
		}
	}
	for _, id := range h.rooms.FileIDs() {
		if !h.owns(id) {
			return true
		}
	}
	return false
}

func (h *handOff) run() {
	h.batch.Lock()
	defer h.batch.Unlock()
	h.runLocked()
}

// runLocked moves each room that this replica holds and does not own. The caller holds h.batch.
func (h *handOff) runLocked() {
	ids := append(h.rel.RoomIDs(), h.rooms.FileIDs()...)
	slices.Sort(ids)
	ids = slices.Compact(ids)
	var wg sync.WaitGroup
	sem := make(chan struct{}, handOffParallel)
	for _, id := range ids {
		if h.owns(id) {
			continue
		}
		sem <- struct{}{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			h.moveRoom(id)
		}()
	}
	wg.Wait()
}

// moveRoom runs the steps for one room in this order: mark and save in the Manager, close the sockets
// after the queued events, then delete both rooms. It never sends Unlock: the new owner sends the same lock value.
func (h *handOff) moveRoom(fileID string) {
	ctx, cancel := context.WithTimeout(context.Background(), max(h.timeout, wopiclient.TransferTimeout(h.rooms.SaveSize(fileID))))
	defer cancel()
	if err := h.rooms.HandOff(ctx, fileID); err != nil {
		slog.Warn("app: the save before the handoff failed; the pages keep their documents", "fileID", fileID, "error", err)
	}
	h.rel.CloseRoomAfterQueue(fileID, closeRoomMoved, "room moved")
	h.rooms.DropHandedOff(fileID)
	h.rel.DiscardRoom(fileID)
	slog.Info("app: room handed off to the new owner", "fileID", fileID)
}
