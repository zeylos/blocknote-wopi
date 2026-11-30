package app_test

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/zeylos/blocknote-wopi/internal/peers"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

// holdSaves keeps the save loop quiet after the first save of a room, so that a pushed document stays
// unsaved until the handoff saves it.
const holdSaves = `{"saveIntervalMs":600000,"idleFlushMs":600000,"closeGraceMs":100,"pollMs":20}`

const roomMoved = websocket.StatusCode(4421)

// duo is two real apps, replica 1 and replica 2, that share one fake host. The file "f-local" starts on
// replica 1. With both replicas in the peer list, replica 2 owns it.
type duo struct {
	*harness
	r1, r2     *instance
	url1, url2 string
	a, b       *page
	epoch      string
	tokens     map[string]string
}

// pickReplicaURLs finds two replica URLs such that the second one wins the rendezvous for "f-local".
func pickReplicaURLs(t *testing.T, dir string) (string, string) {
	t.Helper()
	url1 := "http://127.0.0.1:18201"
	for i := range 200 {
		url2 := fmt.Sprintf("http://127.0.0.1:%d", 18300+i)
		path := filepath.Join(dir, fmt.Sprintf("probe-%d", i))
		if err := os.WriteFile(path, []byte(url1+"\n"+url2+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		ticks := make(chan time.Time)
		polled := make(chan struct{}, 4)
		c, err := peers.New(peers.Config{FakeFile: path, Self: url1}, peers.WithTicks(ticks), peers.WithAfterPoll(func() { polled <- struct{}{} }))
		if err != nil {
			t.Fatal(err)
		}
		c.Start()
		<-polled
		owner := c.Owner("f-local")
		c.Close()
		if owner == url2 {
			return url1, url2
		}
	}
	t.Fatal("no replica URL pair gives the file to the second replica")
	return "", ""
}

// newDuo starts replica 1, which owns the file, and replica 2, which knows replica 1 only. Two pages,
// "a" (alice) and "b" (carol), edited the file on replica 1 and pushed it once: the host holds "# push1\n".
// tune changes the harness before the apps start. The window of replica 1 is always 0.
func newDuo(t *testing.T, tune func(*harness)) *duo {
	t.Helper()
	t.Setenv("BLOCKNOTE_WOPI_FAKE_SAVE", holdSaves)
	h := newHarness(t)
	if tune != nil {
		tune(h)
	}
	dir := t.TempDir()
	d := &duo{harness: h, tokens: map[string]string{}}
	d.url1, d.url2 = pickReplicaURLs(t, dir)
	router := relaytest.NewRouter()
	rep := func(self, file string) *replica {
		path := filepath.Join(dir, file)
		if err := os.WriteFile(path, []byte(d.url1+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return &replica{self: self, peersFile: path, router: router}
	}
	window := h.window
	h.window = 0
	d.r1 = h.startWith(rep(d.url1, "peers-1"))
	h.window = window
	d.r2 = h.startWith(rep(d.url2, "peers-2"))
	router.Add(strings.TrimPrefix(d.url1, "http://"), d.r1.sock)
	router.Add(strings.TrimPrefix(d.url2, "http://"), d.r2.sock)

	h.host.WOPI().Overwrite("f-local", []byte("# host\n"))
	d.tokens["alice"] = d.session("alice")
	d.tokens["carol"] = d.session("carol")
	d.r2.wopiSrc = d.r1.wopiSrc
	d.a, d.b = d.r1.newPage("a", d.tokens["alice"]), d.r1.newPage("b", d.tokens["carol"])
	d.a.join()
	d.a.waitWelcome()
	d.a.fileSeed()
	d.epoch = d.a.epoch
	d.b.join()
	d.b.waitWelcome()
	d.b.waitSynced()
	d.both(d.a, d.b, "edit-a")
	d.both(d.b, d.a, "edit-b")
	if code := d.a.push(true, "# push1\n"); code != http.StatusNoContent {
		t.Fatalf("first push: status %d, want 204", code)
	}
	h.waitHostContent("# push1\n")
	d.a.settle(150 * time.Millisecond)
	d.b.settle(50 * time.Millisecond)
	return d
}

// session returns the session token of a new launch of user on replica 1.
func (d *duo) session(user string) string {
	_, token := d.r1.launch(d.harness, user)
	return token
}

// both makes page from send one edit and waits until page to has it.
func (d *duo) both(from, to *page, text string) {
	d.t.Helper()
	from.edit(text)
	pumpFor(to, func(e relaytest.Entry) bool { return string(e.Update) == text })
}

// pending makes the pages push a document that the Manager of replica 1 holds and no save wrote yet, and
// then edit more: the pages hold content that no push covers.
func (d *duo) pending() {
	d.t.Helper()
	d.both(d.a, d.b, "edit-a2")
	if code := d.a.push(true, "# push2\n"); code != http.StatusNoContent {
		d.t.Fatalf("second push: status %d, want 204", code)
	}
	time.Sleep(100 * time.Millisecond)
	if n := d.putCount(); n != 1 {
		d.t.Fatalf("PutFile ran %d times, want 1: the second push must wait for the handoff", n)
	}
	d.both(d.a, d.b, "edit-a3")
	d.both(d.b, d.a, "edit-b3")
}

// confirmNewOwner makes replica 2 act on the peer list with both replicas.
func (d *duo) confirmNewOwner() { d.r2.confirmPeers(d.url1, d.url2) }

// handOff makes replica 1 act on the peer list with both replicas.
func (d *duo) handOff() { d.r1.confirmPeers(d.url1, d.url2) }

func (d *duo) waitConflict(in *instance) {
	d.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !in.rooms.Conflict(in.wopiSrc) {
		if time.Now().After(deadline) {
			d.t.Fatal("the room did not enter the conflict state")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// untilClose reads the frames up to the close, keeps their facts, and returns the close code.
func (p *page) untilClose() websocket.StatusCode {
	p.t.Helper()
	frames, code := p.c.UntilClose()
	for _, f := range frames {
		p.apply(f)
	}
	return code
}

func (d *duo) wantMoved(pages ...*page) {
	d.t.Helper()
	for _, p := range pages {
		if code := p.untilClose(); code != roomMoved {
			d.t.Fatalf("%s: close code %d, want 4421", p.name, code)
		}
	}
}

func (d *duo) unlockCalls() int { return d.host.Calls("f-local")[wopiclient.OpUnlock] }

func (d *duo) wantLockHeld() {
	d.t.Helper()
	if lock, _ := d.host.WOPI().Lock("f-local"); lock == "" {
		d.t.Fatal("the host holds no lock")
	}
	if n := d.unlockCalls(); n != 0 {
		d.t.Fatalf("Unlock ran %d times, want 0: the new owner sends the same lock value", n)
	}
}

// wantRoomsGone waits until the Manager and the relay of in dropped their rooms. The close of the sockets comes first.
func (d *duo) wantRoomsGone(in *instance) {
	d.t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		held := len(in.rooms.FileIDs()) > 0
		code := in.do(http.MethodGet, "/fakewopi/_relay?room=f-local", "", "").Code
		if !held && code == http.StatusNotFound {
			return
		}
		if time.Now().After(deadline) {
			d.t.Fatalf("a room stays: the manager holds a room: %v, relay query status %d", held, code)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// moveTo makes the pages join replica 2 with their claims.
func (d *duo) moveTo(ps ...*page) {
	for _, p := range ps {
		p.in = d.r2
	}
}

const allEdits = "full(# host\n|edit-a|edit-a2|edit-a3|edit-b|edit-b3)"

func checkPagesSavedAtHandoff(t *testing.T, d *duo) {
	for _, p := range []*page{d.a, d.b} {
		ev := p.lastEvent()
		if ev.Version != d.hostVersion() || !ev.Saved || ev.Epoch != d.epoch || ev.CoverPos != 4 {
			t.Fatalf("%s: host-version %+v, want the saved version at position 4 of epoch %s", p.name, ev, d.epoch)
		}
		if c := p.claim(); c.HostVersion != d.hostVersion() || !c.Unsaved {
			t.Fatalf("%s: claim %+v, want the saved version and unsaved content", p.name, c)
		}
	}
}

// Sequence (a): the owner moves, replica 1 saves and tells the pages, the pages restore on replica 2.
func TestHandoffMovesTheRoomAndThePagesRestoreOnTheNewOwner(t *testing.T) {
	d := newDuo(t, nil)
	d.pending()
	d.confirmNewOwner()
	d.handOff()
	d.wantMoved(d.a, d.b)

	if n := d.putCount(); n != 2 {
		t.Fatalf("PutFile ran %d times, want 2: the push at the handoff is saved once", n)
	}
	d.waitHostContent("# push2\n")
	checkPagesSavedAtHandoff(t, d)
	d.wantLockHeld()
	d.wantRoomsGone(d.r1)

	// A push of a page that still talks to the old owner is forwarded and gets 409 there.
	rec := d.r1.do(http.MethodPut, "/api/file?room=f-local&n=9&pos=6&epoch="+d.epoch, d.tokens["alice"], "# late\n")
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "the room has another epoch or is not live") {
		t.Fatalf("push through replica 1: status %d, body %q, want 409 from the new owner", rec.Code, rec.Body.String())
	}
	if code := d.r1.do(http.MethodPut, "/api/file?n=9&pos=6&epoch="+d.epoch, d.tokens["alice"], "# late\n").Code; code != http.StatusMisdirectedRequest {
		t.Fatalf("push with no room hint on replica 1: status %d, want 421", code)
	}

	// The JOIN of b reaches replica 1 and goes to replica 2 by the forward.
	d.a.in = d.r2
	d.b.in = d.r1
	d.a.join()
	wantRestoreSeeder(t, d.a, d.a.waitWelcome(), d.epoch)
	seed := d.a.restoreSeed()
	if seed != allEdits {
		t.Fatalf("seed %q, want %q", seed, allEdits)
	}
	d.b.join()
	d.b.waitWelcome()
	d.b.waitSynced()
	d.moveTo(d.b)
	wantPlainReplay(t, d.b, d.epoch, seed)
	if d.a.discards+d.b.discards != 0 {
		t.Fatal("a page dropped its document, want the same epoch")
	}

	if code := d.b.push(true, "# final\n"); code != http.StatusNoContent {
		t.Fatalf("push on replica 2: status %d, want 204", code)
	}
	d.waitHostContent("# final\n")
	if n := d.putCount(); n != 3 {
		t.Fatalf("PutFile ran %d times, want 3", n)
	}
	d.wantLockHeld()
}

// Sequence (b): one poll with another peer set and then the old set causes nothing.
func TestAFlapOfThePeerSetMovesNoRoom(t *testing.T) {
	d := newDuo(t, nil)
	d.pending()

	d.r1.setPeers(d.url1, d.url2)
	d.r1.tick()
	d.r1.setPeers(d.url1)
	d.r1.tick()
	d.r1.tick()

	d.a.quiet(300 * time.Millisecond)
	d.b.quiet(50 * time.Millisecond)
	if n := d.putCount(); n != 1 {
		t.Fatalf("PutFile ran %d times, want 1: a flap saves nothing", n)
	}
	if code := d.r1.do(http.MethodGet, "/fakewopi/_relay?room=f-local", "", "").Code; code != http.StatusOK {
		t.Fatalf("relay room query: status %d, want 200: the room stays", code)
	}
	if code := d.a.push(true, "# still here\n"); code != http.StatusNoContent {
		t.Fatalf("push after the flap: status %d, want 204", code)
	}
}

// Sequence (c): a fresh page reaches the new owner first. The window holds the file seed.
func TestFreshPageOnTheNewOwnerWaitsForThePagesWithClaims(t *testing.T) {
	d := newDuo(t, func(h *harness) { h.window = 900 * time.Millisecond })
	d.pending()
	d.r2.do(http.MethodGet, "/healthz", "", "")
	time.Sleep(950 * time.Millisecond)

	d.confirmNewOwner()
	fresh := d.r2.newPage("fresh", d.session("alice"))
	fresh.join()
	if w := fresh.waitWelcome(); w.State != relaytest.StateWaiting || w.Epoch != "" || w.Restore {
		t.Fatalf("fresh: WELCOME %+v, want to wait with no epoch", w)
	}
	fresh.quiet(100 * time.Millisecond)

	d.handOff()
	d.wantMoved(d.a, d.b)
	d.moveTo(d.a, d.b)
	d.a.join()
	wantRestoreSeeder(t, d.a, d.a.waitWelcome(), d.epoch)
	seed := d.a.restoreSeed()
	d.b.join()
	d.b.waitWelcome()
	d.b.waitSynced()
	wantPlainReplay(t, d.b, d.epoch, seed)

	fresh.waitSynced()
	wantPlainReplay(t, fresh, d.epoch, seed)
	if fresh.seedReq != (relaytest.SeedRequest{}) {
		t.Fatalf("fresh: SEED_REQUEST %+v, want none", fresh.seedReq)
	}
	if seed != allEdits {
		t.Fatalf("seed %q, want %q", seed, allEdits)
	}
}

// Sequence (d): the old owner cannot save. The pages keep their documents and the edits reach the host from the new owner.
func TestHandoffWithAFailingSaveStillLetsThePagesRestoreOnTheNewOwner(t *testing.T) {
	d := newDuo(t, nil)
	d.pending()
	d.host.WOPI().FailNext(wopitest.OpPutFile, 1000, http.StatusServiceUnavailable)

	d.confirmNewOwner()
	d.handOff()
	d.wantMoved(d.a, d.b)
	d.host.WOPI().FailNext(wopitest.OpPutFile, 0, 0)
	if n := d.putCount(); n != 1 {
		t.Fatalf("PutFile ran %d times, want 1: the save at the handoff failed", n)
	}
	if got := d.a.lastEvent(); got.Version != d.hostVersion() {
		t.Fatalf("host-version %+v, want the version of the first save only", got)
	}
	d.wantRoomsGone(d.r1)
	d.wantLockHeld()

	d.moveTo(d.a, d.b)
	d.a.join()
	wantRestoreSeeder(t, d.a, d.a.waitWelcome(), d.epoch)
	seed := d.a.restoreSeed()
	d.b.join()
	d.b.waitWelcome()
	d.b.waitSynced()
	wantPlainReplay(t, d.b, d.epoch, seed)
	if seed != allEdits {
		t.Fatalf("seed %q, want %q", seed, allEdits)
	}
	if code := d.b.push(true, "# final\n"); code != http.StatusNoContent {
		t.Fatalf("push on replica 2: status %d, want 204", code)
	}
	d.waitHostContent("# final\n")
	d.wantLockHeld()
}

// Sequence (e): a room in conflict is closed with 4421 and no save. The conflict state is lost.
func TestHandoffOfARoomInConflictWritesNothingAndLosesTheConflictState(t *testing.T) {
	d := newDuo(t, nil)
	d.pending()
	d.host.WOPI().Overwrite("f-local", []byte("# other program\n"))
	dave := d.r1.newPage("dave", d.session("bob"))
	dave.join()
	dave.waitWelcome()
	dave.waitSynced()
	d.waitConflict(d.r1)

	d.confirmNewOwner()
	d.handOff()
	d.wantMoved(d.a, d.b, dave)
	if n := d.putCount(); n != 1 {
		t.Fatalf("PutFile ran %d times, want 1: a room in conflict is not saved", n)
	}
	d.waitHostContent("# other program\n")
	d.wantLockHeld()
	d.wantRoomsGone(d.r1)

	d.moveTo(d.a)
	d.a.join()
	w := d.a.waitWelcome()
	if w.Restore || w.Epoch == d.epoch || w.State != relaytest.StateWaiting {
		t.Fatalf("a: WELCOME %+v, want a file seed with a new epoch: the host file changed", w)
	}
	if d.r2.rooms.Conflict(d.r2.wopiSrc) {
		t.Fatal("the new owner is in conflict state, want the state lost")
	}
}

// Sequence (f): two owners at one time. The save of replica 1 comes first, and the next save of replica 2 finds it.
func TestTwoOwnersTheSecondSaveFindsTheFirstAndWritesNothing(t *testing.T) {
	d := newDuo(t, func(h *harness) {
		h.t.Setenv("BLOCKNOTE_WOPI_FAKE_SAVE", `{"saveIntervalMs":50,"idleFlushMs":50,"closeGraceMs":100,"pollMs":20}`)
	})
	d.r2.confirmPeers(d.url2)
	c := d.r2.newPage("c", d.session("alice"))
	c.join()
	c.waitWelcome()
	c.fileSeed()
	c.edit("edit-c")

	d.a.edit("edit-a2")
	if code := d.a.push(true, "# push-r1\n"); code != http.StatusNoContent {
		t.Fatalf("push on replica 1: status %d, want 204", code)
	}
	d.d1()
	if code := c.push(true, "# push-r2\n"); code != http.StatusNoContent {
		t.Fatalf("push on replica 2: status %d, want 204", code)
	}
	d.waitConflict(d.r2)
	if n := d.putCount(); n != 2 {
		t.Fatalf("PutFile ran %d times, want 2: the push of replica 2 writes nothing", n)
	}
	if got, _ := d.host.WOPI().Content("f-local"); string(got) != "# push-r1\n" {
		t.Fatalf("host file %q, want the save of replica 1", got)
	}
}

// d1 waits until replica 1 wrote the push at the position that the pages hold.
func (d *duo) d1() {
	d.t.Helper()
	d.waitHostContent("# push-r1\n")
}

// Sequence (g): a shutdown of replica 1 while it hands off saves the room once, unlocks nothing, and closes with 4421.
func TestShutdownDuringAHandoffSavesTheRoomOnceAndKeepsTheLock(t *testing.T) {
	d := newDuo(t, nil)
	d.pending()
	d.confirmNewOwner()
	d.host.WOPI().Delay(wopitest.OpPutFile, 300*time.Millisecond)

	d.r1.confirmPeers(d.url1, d.url2)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := d.r1.svc.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	d.wantMoved(d.a, d.b)
	time.Sleep(400 * time.Millisecond)
	d.host.WOPI().Delay(wopitest.OpPutFile, 0)
	if n := d.putCount(); n != 2 {
		t.Fatalf("PutFile ran %d times, want 2: the shutdown must not save the room again", n)
	}
	d.waitHostContent("# push2\n")
	d.wantLockHeld()
}
