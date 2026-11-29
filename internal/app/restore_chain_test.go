package app_test

import (
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

// restoreRig is a harness with two pages, "a" (user alice) and "b" (user carol), that edited the file
// "# host\n" in the first app. The updates are "edit-a" and "edit-b", so the log holds three entries.
type restoreRig struct {
	*harness
	first *instance
	a, b  *page
	epoch string
	base  string
}

// quickSaves shortens the save schedule and the life of an empty room, so that a test sees a room end.
func quickSaves(t *testing.T) {
	t.Helper()
	t.Setenv("BLOCKNOTE_WOPI_FAKE_SAVE", `{"saveIntervalMs":50,"idleFlushMs":50,"closeGraceMs":100,"pollMs":20}`)
}

func newRestoreRig(t *testing.T, tune func(*harness)) *restoreRig {
	t.Helper()
	quickSaves(t)
	h := newHarness(t)
	h.relayTuning = `{"emptyRoomTTLMs":100}`
	if tune != nil {
		tune(h)
	}
	r := &restoreRig{harness: h}
	// The first app runs with no window, so that the setup does not wait. The window is for the apps after it.
	window := h.window
	h.window = 0
	r.first = h.start()
	h.window = window
	h.host.WOPI().Overwrite("f-local", []byte("# host\n"))
	r.base = h.hostVersion()
	_, alice := r.first.launch(h, "alice")
	_, carol := r.first.launch(h, "carol")
	r.a, r.b = r.first.newPage("a", alice), r.first.newPage("b", carol)
	r.a.join()
	r.a.waitWelcome()
	r.a.fileSeed()
	r.epoch = r.a.epoch
	r.b.join()
	r.b.waitWelcome()
	r.b.waitSynced()
	r.a.edit("edit-a")
	pumpFor(r.b, func(e relaytest.Entry) bool { return string(e.Update) == "edit-a" })
	r.b.edit("edit-b")
	pumpFor(r.a, func(e relaytest.Entry) bool { return string(e.Update) == "edit-b" })
	r.a.settle(150 * time.Millisecond)
	r.b.settle(50 * time.Millisecond)
	return r
}

// session returns the session token of a new launch of user in the current app.
func (r *restoreRig) session(user string) string {
	_, token := r.cur.launch(r.harness, user)
	return token
}

// restart ends the first app as a crash does and starts a second one against the same host.
func (r *restoreRig) restart() *instance {
	r.drop()
	second := r.start()
	second.wopiSrc = r.first.wopiSrc
	r.a.in, r.b.in = second, second
	return second
}

func wantRestoreSeeder(t *testing.T, p *page, w relaytest.Welcome, epoch string) {
	t.Helper()
	if !w.Restore || w.Epoch != epoch || w.State != relaytest.StateWaiting || w.Resume {
		t.Fatalf("%s: WELCOME %+v, want a restore seeder of the epoch %s", p.name, w, epoch)
	}
}

func wantPlainReplay(t *testing.T, p *page, epoch string, entries ...string) {
	t.Helper()
	if w := p.welcome; w.Restore || w.Resume || p.epoch != epoch {
		t.Fatalf("%s: WELCOME %+v and epoch %q, want no restore, no resume, epoch %s", p.name, w, p.epoch, epoch)
	}
	if !slices.Equal(p.got, entries) {
		t.Fatalf("%s: entries %q, want %q", p.name, p.got, entries)
	}
}

// Sequence (a): both pages hold unsaved edits, the app restarts, a restores, b merges, a save follows.
func TestRestoreAfterACrashSeedsFromTheFirstPageAndTheOtherPageGetsTheSeed(t *testing.T) {
	r := newRestoreRig(t, nil)
	if !r.a.claim().Unsaved || r.a.claim().HostVersion != r.base {
		t.Fatalf("claim of a %+v, want the base version and unsaved", r.a.claim())
	}
	r.restart()

	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	seed := r.a.restoreSeed()
	if seed != "full(# host\n|edit-a|edit-b)" {
		t.Fatalf("seed %q, want the full state of a with the edit of b", seed)
	}
	pumpFor(r.a, func(relaytest.Event) bool { return true })
	if ev := r.a.lastEvent(); ev.Version != r.base || ev.Epoch != r.epoch || ev.Saved {
		t.Fatalf("host-version %+v, want the base version, epoch %s, saved false", ev, r.epoch)
	}

	r.b.join()
	r.b.waitWelcome()
	r.b.waitSynced()
	wantPlainReplay(t, r.b, r.epoch, seed)
	if r.b.discards != 0 {
		t.Fatal("b dropped its document, want the same epoch")
	}
	if n := r.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times before any push, want 0", n)
	}

	if code := r.b.push(true, "# restored\n"); code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
	r.waitHostContent("# restored\n")
	if n := r.putCount(); n != 1 {
		t.Fatalf("PutFile ran %d times, want 1", n)
	}
	r.a.settle(200 * time.Millisecond)
	if ev := r.a.lastEvent(); ev.Version != r.hostVersion() || !ev.Saved || ev.CoverPos != 1 {
		t.Fatalf("host-version after the save %+v, want the new version at position 1", ev)
	}
}

// The verified version is the base of the check before the first save of the restored epoch.
func TestSaveAfterARestoreFindsAHostFileThatChangedAfterTheRestore(t *testing.T) {
	r := newRestoreRig(t, nil)
	r.restart()
	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	r.a.restoreSeed()
	r.host.WOPI().Overwrite("f-local", []byte("# changed after the restore\n"))

	if code := r.a.push(true, "# restored\n"); code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
	deadline := time.Now().Add(5 * time.Second)
	for !r.cur.rooms.Conflict(r.cur.wopiSrc) {
		if time.Now().After(deadline) {
			t.Fatal("the room did not enter the conflict state")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if n := r.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times, want 0: the host file changed after the restore", n)
	}
	if got, _ := r.host.WOPI().Content("f-local"); string(got) != "# changed after the restore\n" {
		t.Fatalf("host file %q, want the bytes of the other program", got)
	}
}

// Sequence (b): no unsaved content, so the restore writes nothing.
func TestRestoreWithNoUnsavedContentMakesNoPutFile(t *testing.T) {
	r := newRestoreRig(t, nil)
	if code := r.a.push(true, "# saved\n"); code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
	r.waitHostContent("# saved\n")
	r.a.settle(200 * time.Millisecond)
	r.b.settle(50 * time.Millisecond)
	saved := r.hostVersion()
	if r.a.claim().Unsaved || r.a.claim().HostVersion != saved {
		t.Fatalf("claim of a %+v, want the saved version and no unsaved content", r.a.claim())
	}
	before := r.putCount()
	r.restart()

	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	seed := r.a.restoreSeed()
	pumpFor(r.a, func(relaytest.Event) bool { return true })
	if ev := r.a.lastEvent(); ev.Version != saved || !ev.Saved || ev.CoverPos != 1 {
		t.Fatalf("host-version %+v, want the saved version at position 1, saved true", ev)
	}
	r.b.join()
	r.b.waitWelcome()
	r.b.waitSynced()
	wantPlainReplay(t, r.b, r.epoch, seed)

	if code := r.b.push(true, "# rewritten\n"); code != http.StatusAccepted {
		t.Fatalf("PUT /api/file of a restored room with no edit: status %d, want 202", code)
	}
	time.Sleep(300 * time.Millisecond)
	if n := r.putCount(); n != before {
		t.Fatalf("PutFile ran %d times, want %d: no edit, no write", n, before)
	}
	if got, _ := r.host.WOPI().Content("f-local"); string(got) != "# saved\n" {
		t.Fatalf("host file %q, want the saved bytes", got)
	}
}

// Sequence (h): a second restart before the first save. The claim carries the version of the first restore.
func TestRestoreAfterARestoreUsesTheVersionThatTheFirstRestoreVerified(t *testing.T) {
	r := newRestoreRig(t, nil)
	r.restart()
	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	r.a.restoreSeed()
	r.a.settle(200 * time.Millisecond)
	claim := r.a.claim()
	if claim.HostVersion != r.base || !claim.Unsaved {
		t.Fatalf("claim of a after the first restore %+v, want the base version and unsaved", claim)
	}

	r.restart()
	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	seed := r.a.restoreSeed()
	r.b.join()
	r.b.waitWelcome()
	r.b.waitSynced()
	wantPlainReplay(t, r.b, r.epoch, seed)

	if code := r.a.push(true, "# after two restarts\n"); code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
	r.waitHostContent("# after two restarts\n")
	if n := r.putCount(); n != 1 {
		t.Fatalf("PutFile ran %d times, want 1", n)
	}
}

// Sequence (c): a stale page, a page with no epoch, and a new user reach the new process first.
func TestPagesWithNoValidClaimDoNotStartAFileSeedInsideTheWindow(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 1500 * time.Millisecond
		h.relayTuning = `{"emptyRoomTTLMs":100,"restoreRefusedWaitMs":300}`
	})
	_, bob := r.first.launch(r.harness, "bob")
	r.restart()

	stale := r.first.newPage("stale", r.session("carol"))
	stale.in = r.cur
	stale.epoch, stale.instance, stale.next = r.epoch, r.a.instance, 3
	stale.rec = &hostRecord{version: "an-old-version", coverPos: 1, saved: true}
	stale.join()
	reload := r.cur.newPage("reload", r.session("carol"))
	newUser := r.cur.newPage("new-user", bob)
	for _, p := range []*page{stale, reload, newUser} {
		if p != stale {
			p.join()
		}
		w := p.waitWelcome()
		if w.State != relaytest.StateWaiting || w.Epoch != "" || w.Restore {
			t.Fatalf("%s: WELCOME %+v, want to wait with no epoch", p.name, w)
		}
	}
	for _, p := range []*page{stale, reload, newUser} {
		p.quiet(100 * time.Millisecond)
	}

	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	seed := r.a.restoreSeed()
	for _, p := range []*page{stale, reload, newUser} {
		p.waitSynced()
		wantPlainReplay(t, p, r.epoch, seed)
		if p.epoch != r.epoch {
			t.Fatalf("%s: epoch %q, want %q", p.name, p.epoch, r.epoch)
		}
	}
	if n := r.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times, want 0", n)
	}
}

func TestWindowThatEndsWithNoValidClaimGivesAFileSeedByTheFirstWriter(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 300 * time.Millisecond
		h.relayTuning = `{"emptyRoomTTLMs":100,"restoreRefusedWaitMs":100}`
	})
	r.restart()
	stale := r.cur.newPage("stale", r.session("carol"))
	stale.epoch, stale.instance, stale.next = r.epoch, r.a.instance, 3
	stale.rec = &hostRecord{version: "an-old-version", coverPos: 1, saved: true}
	stale.join()
	stale.waitWelcome()
	reload := r.cur.newPage("reload", r.session("carol"))
	reload.join()
	reload.waitWelcome()

	stale.fileSeed()
	reload.waitSynced()
	if stale.epoch == r.epoch || stale.epoch == "" || reload.epoch != stale.epoch {
		t.Fatalf("epochs %q and %q, want the same new epoch", stale.epoch, reload.epoch)
	}
	wantPlainReplay(t, reload, stale.epoch, "# host\n")
	if n := r.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times, want 0", n)
	}

	r.a.join()
	if w := r.a.waitWelcome(); w.Restore || w.Epoch == r.epoch {
		t.Fatalf("a: WELCOME %+v, want the new epoch and no restore", w)
	}
}

func TestPagesAfterTheWindowStartAFileSeedWithANewEpoch(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 50 * time.Millisecond
		h.relayTuning = `{"emptyRoomTTLMs":100,"restoreRefusedWaitMs":200}`
	})
	r.restart()
	reload := r.cur.newPage("reload", r.session("carol"))
	time.Sleep(120 * time.Millisecond)

	t.Run("a page with no epoch seeds at once", func(t *testing.T) {
		reload.join()
		if w := reload.waitWelcome(); w.State != relaytest.StateWaiting || w.Epoch == "" || w.Epoch == r.epoch {
			t.Fatalf("WELCOME %+v, want a file seed with a new epoch at once", w)
		}
		reload.fileSeed()
		r.a.join()
		if w := r.a.waitWelcome(); w.Restore || w.Epoch != reload.epoch || w.Epoch == r.epoch {
			t.Fatalf("a: WELCOME %+v, want the new epoch of the seed of the other page", w)
		}
		r.a.waitSynced()
		wantPlainReplay(t, r.a, reload.epoch, "# host\n")
		if r.a.discards != 1 {
			t.Fatalf("a dropped its document %d times, want once: another epoch", r.a.discards)
		}
	})
}

func TestRestoreWindowStartsAtTheFirstHTTPRequestOfTheProcess(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 300 * time.Millisecond
		h.relayTuning = `{"emptyRoomTTLMs":100}`
	})
	r.restart()
	time.Sleep(400 * time.Millisecond)
	late := r.cur.newPage("late", r.session("carol"))
	late.join()
	if w := late.waitWelcome(); w.State != relaytest.StateWaiting || w.Epoch != "" || w.Restore {
		t.Fatalf("WELCOME %+v, want to wait with no epoch: the window counts from the first request", w)
	}
	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
}

func TestRestoreWindowEndsAfterTheFirstHTTPRequestOfTheProcess(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 300 * time.Millisecond
		h.relayTuning = `{"emptyRoomTTLMs":100}`
	})
	r.restart()
	late := r.cur.newPage("late", r.session("carol"))
	time.Sleep(400 * time.Millisecond)
	late.join()
	if w := late.waitWelcome(); w.State != relaytest.StateWaiting || w.Epoch == "" || w.Epoch == r.epoch || w.Restore {
		t.Fatalf("WELCOME %+v, want a file seed with a new epoch at once: the launch request started the window", w)
	}
}

func TestStalePageAfterTheWindowWaitsForTheRefusedWaitAndThenSeedsFromTheFile(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 50 * time.Millisecond
		h.relayTuning = `{"emptyRoomTTLMs":100,"restoreRefusedWaitMs":250}`
	})
	r.restart()
	time.Sleep(120 * time.Millisecond)
	stale := r.cur.newPage("stale", r.session("carol"))
	stale.epoch, stale.instance, stale.next = r.epoch, r.a.instance, 3
	stale.rec = &hostRecord{version: "an-old-version", coverPos: 1, saved: true}
	start := time.Now()
	stale.join()
	if w := stale.waitWelcome(); w.State != relaytest.StateWaiting || w.Epoch != "" {
		t.Fatalf("WELCOME %+v, want to wait with no epoch", w)
	}
	stale.fileSeed()
	if time.Since(start) < 200*time.Millisecond {
		t.Fatalf("the file seed started after %v, want the refused wait", time.Since(start))
	}
	if stale.epoch == r.epoch || stale.epoch == "" {
		t.Fatalf("epoch %q, want a new epoch", stale.epoch)
	}
}

// Sequence (d): the host file changed while the app was down.
func TestRestoreIsRefusedWhenTheHostFileChangedWhileTheAppWasDown(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 400 * time.Millisecond
		h.relayTuning = `{"emptyRoomTTLMs":100,"restoreRefusedWaitMs":300}`
	})
	r.drop()
	r.host.WOPI().Overwrite("f-local", []byte("# changed by another program\n"))
	second := r.start()
	r.a.in, r.b.in = second, second

	r.a.join()
	if w := r.a.waitWelcome(); w.Restore || w.State != relaytest.StateWaiting || w.Epoch != "" {
		t.Fatalf("a: WELCOME %+v, want to wait with no epoch", w)
	}
	r.b.join()
	r.b.waitWelcome()
	r.a.fileSeed()
	r.b.waitSynced()
	if r.a.epoch == r.epoch || r.b.epoch != r.a.epoch {
		t.Fatalf("epochs %q and %q, want one new epoch (the old one is %q)", r.a.epoch, r.b.epoch, r.epoch)
	}
	wantPlainReplay(t, r.b, r.a.epoch, "# changed by another program\n")
	if r.a.discards != 1 || r.b.discards != 1 {
		t.Fatalf("pages dropped their documents %d and %d times, want once each", r.a.discards, r.b.discards)
	}
	if n := r.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times, want 0", n)
	}
}

// Sequence (e): the restore seeder leaves before SEEDED.
func TestRestoreSeederThatLeavesBeforeSeededGivesTheRestoreToAnotherPageOfTheEpoch(t *testing.T) {
	r := newRestoreRig(t, nil)
	r.restart()
	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	pumpFor[relaytest.SeedRequest](r.a, nil)
	r.b.join()
	if w := r.b.waitWelcome(); w.Restore || w.Epoch != r.epoch || w.State != relaytest.StateWaiting {
		t.Fatalf("b: WELCOME %+v, want to wait for the seed of a, in the epoch %s", w, r.epoch)
	}
	r.a.c.Close()

	seed := r.b.restoreSeed()
	if seed != "full(# host\n|edit-a|edit-b)" {
		t.Fatalf("seed of b %q, want its full state", seed)
	}
	if r.b.epoch != r.epoch || r.b.discards != 0 {
		t.Fatalf("b epoch %q (discards %d), want the old epoch and no drop", r.b.epoch, r.b.discards)
	}
	r.a.join()
	r.a.waitWelcome()
	r.a.waitSynced()
	if r.a.epoch != r.epoch || !slices.Equal(r.a.got, []string{seed}) {
		t.Fatalf("a: epoch %q, entries %q, want the epoch %s and the seed of b", r.a.epoch, r.a.got, r.epoch)
	}
	if code := r.b.push(true, "# by b\n"); code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
	r.waitHostContent("# by b\n")
}

// Sequence (f): the room ended in the same process after a final save that no page saw.
func TestRestoreAfterTheRoomEndedUsesTheVersionOfTheLastSave(t *testing.T) {
	r := newRestoreRig(t, nil)
	if code := r.a.push(true, "# one\n"); code != http.StatusNoContent {
		t.Fatalf("first PUT: status %d", code)
	}
	r.waitHostContent("# one\n")
	r.a.settle(200 * time.Millisecond)
	r.b.settle(50 * time.Millisecond)
	first := r.hostVersion()
	if r.a.rec == nil || r.a.rec.version != first {
		t.Fatalf("record of a %+v, want the first saved version %q", r.a.rec, first)
	}

	r.a.edit("edit-a2")
	pumpFor(r.b, func(e relaytest.Entry) bool { return string(e.Update) == "edit-a2" })
	r.host.WOPI().Delay(wopitest.OpPutFile, 400*time.Millisecond)
	if code := r.a.push(true, "# two\n"); code != http.StatusNoContent {
		t.Fatalf("second PUT: status %d", code)
	}
	r.a.c.Close()
	r.b.c.Close()
	r.waitHostContent("# two\n")
	r.host.WOPI().Delay(wopitest.OpPutFile, 0)
	second := r.hostVersion()
	if second == first {
		t.Fatal("the second save kept the version")
	}
	r.waitEnded(r.cur)

	claim := r.a.claim()
	if claim.HostVersion != first || !claim.Unsaved || claim.Next != 4 {
		t.Fatalf("claim of a %+v, want the first version, unsaved, position 4", claim)
	}
	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	r.a.restoreSeed()
	pumpFor(r.a, func(relaytest.Event) bool { return true })
	if ev := r.a.lastEvent(); ev.Version != second || ev.Saved {
		t.Fatalf("host-version %+v, want the version of the last save %q and saved false", ev, second)
	}
	before := r.putCount()
	if code := r.a.push(true, "# three\n"); code != http.StatusNoContent {
		t.Fatalf("third PUT: status %d", code)
	}
	r.waitHostContent("# three\n")
	if n := r.putCount(); n != before+1 {
		t.Fatalf("PutFile ran %d times, want %d: the base of the save is the version of the record", n, before+1)
	}
}

// Sequence (g): the Manager holds a retained document that the page does not cover.
func TestRestoreIsRefusedWhenTheManagerHoldsADocumentAboveThePositionOfThePage(t *testing.T) {
	for _, tt := range []struct {
		name    string
		next    uint64
		restore bool
	}{
		{"document above the position of the page", 2, false},
		{"document at the position of the page", 3, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := newRestoreRig(t, nil)
			r.host.WOPI().FailNext(wopitest.OpPutFile, 1000, http.StatusServiceUnavailable)
			if code := r.a.push(true, "# retained\n"); code != http.StatusNoContent {
				t.Fatalf("PUT: status %d", code)
			}
			r.a.c.Close()
			r.b.c.Close()
			deadline := time.Now().Add(5 * time.Second)
			for r.cur.do(http.MethodGet, "/fakewopi/_relay?room=f-local", "", "").Code != http.StatusNotFound {
				if time.Now().After(deadline) {
					t.Fatal("the relay room did not end")
				}
				time.Sleep(10 * time.Millisecond)
			}
			if _, held := r.cur.rooms.Document(r.cur.wopiSrc); !held {
				t.Fatal("the Manager dropped the document that it could not save")
			}

			c := r.cur.newPage("c", r.session("carol"))
			c.epoch, c.instance, c.next = r.epoch, r.a.instance, tt.next
			c.rec = &hostRecord{version: r.base, coverPos: 1, saved: true}
			c.join()
			w := c.waitWelcome()
			if tt.restore {
				wantRestoreSeeder(t, c, w, r.epoch)
				return
			}
			if w.Restore || w.Epoch == r.epoch || w.State != relaytest.StateWaiting {
				t.Fatalf("WELCOME %+v, want a file seed with a new epoch", w)
			}
			c.fileSeed()
			if len(c.doc) != 1 || c.doc[0] != "# retained\n" {
				t.Fatalf("document of c %q, want the retained document of the Manager", c.doc)
			}
		})
	}
}

// Sequence (i), first part: the slow page C holds a position below the cover position and sends no claim.
func TestSlowPageWithNoClaimDoesNotDecideTheRestore(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 1500 * time.Millisecond
		h.relayTuning = `{"emptyRoomTTLMs":100,"restoreRefusedWaitMs":300}`
	})
	if code := r.a.push(true, "# saved\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d", code)
	}
	r.waitHostContent("# saved\n")
	r.a.settle(200 * time.Millisecond)
	saved := r.hostVersion()

	slow := r.first.newPage("slow", r.session("carol"))
	slow.epoch, slow.instance, slow.next = r.epoch, r.a.instance, 1
	if claim := slow.claim(); claim.HostVersion != "" || !claim.Unsaved {
		t.Fatalf("claim of the slow page %+v, want no host version", claim)
	}
	r.restart()
	slow.in = r.cur

	slow.join()
	if w := slow.waitWelcome(); w.Restore || w.State != relaytest.StateWaiting || w.Epoch != "" {
		t.Fatalf("slow: WELCOME %+v, want to wait with no epoch", w)
	}
	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
	seed := r.a.restoreSeed()
	slow.waitSynced()
	wantPlainReplay(t, slow, r.epoch, seed)
	if slow.epoch != r.epoch {
		t.Fatalf("slow: epoch %q, want %q", slow.epoch, r.epoch)
	}
	pumpFor(r.a, func(relaytest.Event) bool { return true })
	if ev := r.a.lastEvent(); ev.Version != saved || !ev.Saved {
		t.Fatalf("host-version %+v, want the saved version, saved true", ev)
	}
}

// Sequence (i), second part: the rules of the server alone refuse a position below the last save record.
func TestServerRefusesAPositionBelowTheLastSaveRecord(t *testing.T) {
	r := newRestoreRig(t, nil)
	if code := r.a.push(true, "# saved\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d", code)
	}
	r.waitHostContent("# saved\n")
	r.a.settle(200 * time.Millisecond)
	saved := r.hostVersion()
	r.a.c.Close()
	r.b.c.Close()
	r.waitEnded(r.cur)

	slow := r.cur.newPage("slow", r.session("carol"))
	slow.epoch, slow.instance, slow.next = r.epoch, r.a.instance, 1
	slow.rec = &hostRecord{version: saved, coverPos: 3, saved: true}
	slow.join()
	if w := slow.waitWelcome(); w.Restore || w.Epoch == r.epoch || w.State != relaytest.StateWaiting {
		t.Fatalf("slow: WELCOME %+v, want a file seed with a new epoch: the claim holds a position below the record", w)
	}
}

func TestServerAcceptsTheLastSaveRecordForAPageThatCoversIt(t *testing.T) {
	r := newRestoreRig(t, nil)
	if code := r.a.push(true, "# saved\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d", code)
	}
	r.waitHostContent("# saved\n")
	r.a.settle(200 * time.Millisecond)
	r.a.c.Close()
	r.b.c.Close()
	r.waitEnded(r.cur)

	r.a.join()
	wantRestoreSeeder(t, r.a, r.a.waitWelcome(), r.epoch)
}
