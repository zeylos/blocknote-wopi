package room

import (
	"sync"
	"testing"
	"time"
)

type deletedRecorder struct {
	mu  sync.Mutex
	ids []string
}

func (d *deletedRecorder) record(fileID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.ids = append(d.ids, fileID)
}

func (d *deletedRecorder) get() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.ids...)
}

func TestOnRoomDeletedHook(t *testing.T) {
	const wopiSrc = "https://drive.example/wopi/files/f-1"

	t.Run("fires after the final save and unlock", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		rec := &deletedRecorder{}
		m := newTestManager(client, clock, WithOnRoomDeleted(rec.record))

		observe(m, wopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
		mustPutDocumentAs(t, m, wopiSrc, "document-1", "alice")
		m.OnJoin("f-1", "alice", true)
		m.OnLeave("f-1", "alice", true)

		m.evaluateAll()
		if got := rec.get(); len(got) != 0 {
			t.Fatalf("hook fired before the close grace: %v", got)
		}
		clock.Advance(closeGrace)
		m.evaluateAll()
		if got := rec.get(); len(got) != 1 || got[0] != "f-1" {
			t.Fatalf("hook calls = %v, want [f-1]", got)
		}
	})

	t.Run("fires at the idle GC", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		rec := &deletedRecorder{}
		m := newTestManager(client, clock, WithOnRoomDeleted(rec.record))

		observe(m, wopiSrc, "f-1", "alice", "tok-a", false, clock.Now().Add(time.Minute))
		clock.Advance(2 * time.Minute)
		m.evaluateAll()
		clock.Advance(gcIdleTimeout)
		m.evaluateAll()
		if got := rec.get(); len(got) != 1 || got[0] != "f-1" {
			t.Fatalf("hook calls = %v, want [f-1]", got)
		}
	})
}
