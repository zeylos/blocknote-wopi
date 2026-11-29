package app_test

import (
	"encoding/json"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

type hostVersionPayload struct {
	Version  string `json:"version"`
	Epoch    string `json:"epoch"`
	Instance string `json:"instance"`
	CoverPos uint64 `json:"coverPos"`
	Saved    bool   `json:"saved"`
}

func parseHostVersion(t *testing.T, e relaytest.Event) hostVersionPayload {
	t.Helper()
	var p hostVersionPayload
	if err := json.Unmarshal([]byte(e.Payload), &p); err != nil {
		t.Fatalf("host-version payload %q: %v", e.Payload, err)
	}
	return p
}

// hostVersionsIn returns the host-version events among frames, in order.
func hostVersionsIn(t *testing.T, frames []any) []hostVersionPayload {
	t.Helper()
	var out []hostVersionPayload
	for _, f := range frames {
		if e, ok := f.(relaytest.Event); ok && e.Name == "host-version" {
			out = append(out, parseHostVersion(t, e))
		}
	}
	return out
}

func (s *stack) hostVersion() string {
	s.t.Helper()
	rec := s.do(http.MethodGet, "/fakewopi/_state", "", "")
	var st struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		s.t.Fatalf("decode /fakewopi/_state: %v", err)
	}
	return st.Version
}

func (s *stack) pushQuery(sessionToken, epoch string, pos uint64, full bool, body string) int {
	s.t.Helper()
	target := "/api/file?n=1&pos=" + strconv.FormatUint(pos, 10) + "&epoch=" + epoch
	if full {
		target += "&full=1"
	}
	return s.do(http.MethodPut, target, sessionToken, body).Code
}

// fastSaves shortens the save schedule of the next stack.
func fastSaves(t *testing.T) {
	t.Helper()
	t.Setenv("BLOCKNOTE_WOPI_FAKE_SAVE", `{"saveIntervalMs":50,"idleFlushMs":50,"pollMs":20}`)
}

// seedFromHost runs a file seed of the writer and returns its events. An empty file gives a seed with no update.
func (s *stack) seedFromHost(name, sessionToken string) (*relaytest.Conn, string) {
	s.t.Helper()
	c := s.dial(name)
	c.Join(sessionToken)
	w := relaytest.Expect[relaytest.Welcome](c)
	relaytest.Expect[relaytest.SeedRequest](c)
	if body := s.getFile(sessionToken); body != "" {
		c.Update([]byte(body))
	}
	c.Seeded()
	relaytest.Wait[relaytest.Synced](c, nil)
	return c, w.Epoch
}

func TestFileSeedGivesTheHostVersionAtTheEndOfTheSeed(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	base := s.hostVersion()

	c, epoch := s.seedFromHost("alice", alice)
	ev := parseHostVersion(t, relaytest.Wait(c, eventNamed("host-version")))
	if ev.Version != base || ev.CoverPos != 1 || !ev.Saved || ev.Epoch != epoch || ev.Instance == "" {
		t.Fatalf("event %+v, want version %q at position 1, saved, epoch %s", ev, base, epoch)
	}
}

func TestFileSeedOfAnEmptyFileGivesTheHostVersionAtPositionZero(t *testing.T) {
	s := newStack(t)
	_, alice := s.launch("alice", time.Hour)
	base := s.hostVersion()

	c, _ := s.seedFromHost("alice", alice)
	ev := parseHostVersion(t, relaytest.Wait(c, eventNamed("host-version")))
	if ev.Version != base || ev.CoverPos != 0 || !ev.Saved {
		t.Fatalf("event %+v, want version %q at position 0", ev, base)
	}
}

func TestPushWithFullGivesOneEventAtThePositionOfThePush(t *testing.T) {
	fastSaves(t)
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	base := s.hostVersion()

	c, epoch := s.seedFromHost("alice", alice)
	seedEvent := parseHostVersion(t, relaytest.Wait(c, eventNamed("host-version")))
	edit(t, c)
	edit(t, c)
	if code := s.pushQuery(alice, epoch, 2, true, "# edited\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d, want 204", code)
	}
	ev := parseHostVersion(t, relaytest.Wait(c, eventNamed("host-version")))
	if ev.Version == base || ev.Version != s.hostVersion() {
		t.Fatalf("event version %q, want the version of the saved file %q (not the base %q)", ev.Version, s.hostVersion(), base)
	}
	if ev.CoverPos != 2 || !ev.Saved || ev.Epoch != epoch || ev.Instance != seedEvent.Instance {
		t.Fatalf("event %+v, want position 2 of the push and not the head 3", ev)
	}
}

func TestPushWithoutFullGivesNoEvent(t *testing.T) {
	fastSaves(t)
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")

	c, epoch := s.seedFromHost("alice", alice)
	relaytest.Wait(c, eventNamed("host-version"))
	edit(t, c)
	if code := s.pushQuery(alice, epoch, 2, false, "# edited\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d, want 204", code)
	}
	s.waitHostContent(access, "# edited\n")
	if got := hostVersionsIn(t, c.Collect(300*time.Millisecond)); len(got) != 0 {
		t.Fatalf("events %+v after a push with no full, want none", got)
	}
}

func TestRoomWithNoEditGetsTheSeedEventAndNoWrite(t *testing.T) {
	fastSaves(t)
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	before := s.putCount()

	c, epoch := s.seedFromHost("alice", alice)
	if code := s.pushQuery(alice, epoch, 1, true, "# rewritten\n"); code != http.StatusAccepted {
		t.Fatalf("PUT of an unedited room: status %d, want 202", code)
	}
	events := hostVersionsIn(t, c.Collect(400*time.Millisecond))
	if len(events) != 1 || events[0].CoverPos != 1 || events[0].Version != s.hostVersion() {
		t.Fatalf("events %+v, want only the event of the seed", events)
	}
	if n := s.putCount(); n != before {
		t.Fatalf("PutFile ran %d times, want %d", n, before)
	}
}

func TestSeedFromTheRetainedDocumentGivesTheEventWithSavedFalse(t *testing.T) {
	fastSaves(t)
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	// The first request of the session registers its token in the room Manager.
	s.getFile(alice)
	if err := s.rooms.PutDocument(s.wopiSrc, []byte("# retained\n"), fileapi.DocumentMeta{UserID: "alice"}); err != nil {
		t.Fatal(err)
	}
	s.waitHostContent(access, "# retained\n")

	c, epoch := s.seedFromHost("alice", alice)
	got := hostVersionsIn(t, c.Collect(300*time.Millisecond))
	if len(got) != 1 || got[0].Saved || got[0].CoverPos != 1 || got[0].Epoch != epoch || got[0].Version != s.hostVersion() {
		t.Fatalf("events %+v after a seed from the retained document, want one event of the host version with saved false", got)
	}
	edit(t, c)
	if code := s.pushQuery(alice, epoch, 2, true, "# edited\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d, want 204", code)
	}
	ev := parseHostVersion(t, relaytest.Wait(c, eventNamed("host-version")))
	if ev.CoverPos != 2 || ev.Epoch != epoch || ev.Version != s.hostVersion() {
		t.Fatalf("event %+v after the first save of the new epoch", ev)
	}
}

// pushFull sends a push with full=1 through the shutdown stack.
func (s *shutdownStack) pushFull(pos uint64, n int, full bool, body string) {
	s.t.Helper()
	target := "/api/file?n=" + strconv.Itoa(n) + "&pos=" + strconv.FormatUint(pos, 10) + "&epoch=" + s.epoch
	if full {
		target += "&full=1"
	}
	if code, _ := s.request(http.MethodPut, target, body); code != http.StatusNoContent {
		s.t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
}

func (s *shutdownStack) hostVersion() string {
	s.t.Helper()
	st, _ := s.host.Stats("f-local")
	return st.Version
}

func TestNewerPushDuringASlowPutFileDoesNotChangeTheEventOfTheOlderSave(t *testing.T) {
	s := newShutdownStack(t, 5*time.Second)
	s.seedAndEdit()
	s.host.Delay(wopitest.OpPutFile, 500*time.Millisecond)
	s.pushFull(2, 1, true, "# first\n")
	select {
	case <-s.putStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("the save did not start")
	}
	edit(t, s.conn)
	s.pushFull(3, 2, false, "# second\n")

	var ev hostVersionPayload
	for {
		e := relaytest.Wait(s.conn, eventNamed("host-version"))
		if p := parseHostVersion(t, e); p.CoverPos != 1 {
			ev = p
			break
		}
	}
	if ev.CoverPos != 2 || !ev.Saved || ev.Epoch != s.epoch || ev.Version != s.hostVersion() {
		t.Fatalf("event %+v, want the position 2 and the version of the first save %q", ev, s.hostVersion())
	}

	// The flush of the second push has no full mark: it gives no event.
	if err := s.svc.Shutdown(t.Context()); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	frames, _ := s.conn.UntilClose()
	if got := hostVersionsIn(t, frames); len(got) != 0 {
		t.Fatalf("events %+v after the save of a push with no full, want none", got)
	}
	if got, _ := s.host.Content("f-local"); string(got) != "# second\n" {
		t.Fatalf("the host file holds %q, want the second push", got)
	}
}

func TestShutdownDeliversTheEventOfTheLastFlushBeforeTheClose(t *testing.T) {
	s := newShutdownStack(t, 5*time.Second)
	s.seedAndEdit()
	s.host.Delay(wopitest.OpPutFile, 200*time.Millisecond)
	s.pushFull(2, 1, true, "# edited\n")

	if err := s.svc.Shutdown(t.Context()); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	frames, code := s.conn.UntilClose()
	if code != 4410 {
		t.Fatalf("close code %d, want 4410", code)
	}
	events := hostVersionsIn(t, frames)
	if len(events) == 0 {
		t.Fatal("no host-version event reached the client before the close")
	}
	last := events[len(events)-1]
	if last.CoverPos != 2 || last.Version != s.hostVersion() || last.Epoch != s.epoch {
		t.Fatalf("last event %+v, want position 2 and the version of the flush %q", last, s.hostVersion())
	}
}
