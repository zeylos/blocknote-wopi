package peers

import (
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func writePeersFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func newFileCluster(t *testing.T, path string, ft *fakeTicker) *Cluster {
	t.Helper()
	c, err := New(Config{FakeFile: path, Self: "http://127.0.0.1:7001"})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	c.newTicker = func(time.Duration) ticker { return ft }
	return c
}

func TestReadPeersFileAcceptsHostPortAndURLAndIgnoresNoise(t *testing.T) {
	path := filepath.Join(t.TempDir(), "peers")
	writePeersFile(t, path, "# peers\n\n127.0.0.1:7002\nhttp://127.0.0.1:7001/\n  127.0.0.1:7002  \r\n")
	got, err := readPeersFile(path)
	if err != nil {
		t.Fatalf("readPeersFile() error = %v", err)
	}
	want := []string{"http://127.0.0.1:7001", "http://127.0.0.1:7002"}
	if !equalStrings(got, want) {
		t.Fatalf("peers = %v, want %v", got, want)
	}
}

func TestReadPeersFileRejectsABadLine(t *testing.T) {
	path := filepath.Join(t.TempDir(), "peers")
	writePeersFile(t, path, "127.0.0.1:7002\nftp://x:1\n")
	if _, err := readPeersFile(path); err == nil {
		t.Fatal("readPeersFile() accepted a bad line")
	}
}

func TestFileClusterFollowsTheFileAtEachPollAndKeepsTheSetOnAnError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "peers")
	writePeersFile(t, path, "127.0.0.1:7001\n127.0.0.1:7002\n")
	ft := newFakeTicker()
	c := newFileCluster(t, path, ft)
	resolved := make(chan struct{}, 1)
	c.afterResolve = func() { resolved <- struct{}{} }

	c.Start()
	defer c.Close()
	<-resolved
	if got, want := c.Peers(), []string{"http://127.0.0.1:7001", "http://127.0.0.1:7002"}; !equalStrings(got, want) {
		t.Fatalf("peers after Start = %v, want %v", got, want)
	}

	writePeersFile(t, path, "127.0.0.1:7002\n")
	ft.c <- time.Now()
	<-resolved
	got := c.Peers()
	if !equalStrings(got, []string{"http://127.0.0.1:7002"}) {
		t.Fatalf("peers after a rewrite = %v", got)
	}
	got[0] = "http://changed"
	if again := c.Peers(); !equalStrings(again, []string{"http://127.0.0.1:7002"}) {
		t.Fatalf("Peers() returns the internal slice: %v", again)
	}
	if c.IsSelf("any-file") {
		t.Fatal("this replica owns a file although it is not in the peer set")
	}

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	ft.c <- time.Now()
	<-resolved
	if got := c.Peers(); !equalStrings(got, []string{"http://127.0.0.1:7002"}) {
		t.Fatalf("peers after a read error = %v, want the previous set", got)
	}
}

func TestNewWithAFileNeedsAValidSelf(t *testing.T) {
	if _, err := New(Config{FakeFile: "peers", Self: "not a url"}); err == nil {
		t.Fatal("New() accepted a bad self URL")
	}
}

type change struct{ old, new []string }

type changeLog struct {
	mu      sync.Mutex
	entries []change
}

func (l *changeLog) add(oldPeers, newPeers []string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.entries = append(l.entries, change{oldPeers, newPeers})
}

func (l *changeLog) all() []change {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]change(nil), l.entries...)
}

func TestOnChangeRunsOnlyWhenTwoPollsGiveTheSameNewSet(t *testing.T) {
	resolver := &fakeResolver{}
	resolver.setAddrs([]net.IPAddr{{IP: net.ParseIP("10.0.0.1")}})
	ft := newFakeTicker()
	c := newTestDNSCluster(resolver, ft)
	resolved := make(chan struct{}, 1)
	c.afterResolve = func() { resolved <- struct{}{} }
	var first, second changeLog
	c.OnChange(first.add)
	c.OnChange(second.add)

	c.Start()
	defer c.Close()
	<-resolved
	a, b := "http://10.0.0.1:8080", "http://10.0.0.2:8080"
	if got := first.all(); len(got) != 1 || len(got[0].old) != 0 || !equalStrings(got[0].new, []string{a}) {
		t.Fatalf("changes after the first poll = %v, want one change from the empty set to [%s]", got, a)
	}

	ft.c <- time.Now() // same set
	<-resolved
	if got := first.all(); len(got) != 1 {
		t.Fatalf("a poll with the same set called the hook: %v", got)
	}

	resolver.setErr(net.UnknownNetworkError("down"))
	ft.c <- time.Now() // failed poll
	<-resolved
	if got := first.all(); len(got) != 1 {
		t.Fatalf("a failed poll called the hook: %v", got)
	}

	resolver.setAddrs([]net.IPAddr{{IP: net.ParseIP("10.0.0.1")}, {IP: net.ParseIP("10.0.0.2")}})
	ft.c <- time.Now() // the first poll with the new set
	<-resolved
	if got := first.all(); len(got) != 1 {
		t.Fatalf("one poll with a new set called the hook: %v", got)
	}
	if cur := c.Peers(); !equalStrings(cur, []string{a, b}) {
		t.Fatalf("Peers() after one poll = %v, want the new set for the ownership of new requests", cur)
	}
	ft.c <- time.Now() // the second poll confirms it
	<-resolved
	got := first.all()
	if len(got) != 2 || !equalStrings(got[1].old, []string{a}) || !equalStrings(got[1].new, []string{a, b}) {
		t.Fatalf("changes = %v, want a second change [%s] to [%s %s]", got, a, a, b)
	}
	if len(second.all()) != 2 {
		t.Fatalf("the second subscriber saw %d changes, want 2", len(second.all()))
	}
	if cur := c.Peers(); !equalStrings(cur, []string{a, b}) {
		t.Fatalf("Peers() = %v", cur)
	}

	checkEmptySetNeedsTwoPolls(t, resolver, ft, resolved, &first)
}

func TestAFlapOfThePeerSetCallsNoChangeHook(t *testing.T) {
	resolver := &fakeResolver{}
	both := []net.IPAddr{{IP: net.ParseIP("10.0.0.1")}, {IP: net.ParseIP("10.0.0.2")}}
	resolver.setAddrs(both)
	ft := newFakeTicker()
	c := newTestDNSCluster(resolver, ft)
	resolved := make(chan struct{}, 1)
	c.afterResolve = func() { resolved <- struct{}{} }
	var changes changeLog
	var pending []string
	var pendingMu sync.Mutex
	c.OnChange(changes.add)
	c.OnPending(func(p []string) {
		pendingMu.Lock()
		defer pendingMu.Unlock()
		pending = p
	})

	c.Start()
	defer c.Close()
	<-resolved

	resolver.setAddrs(both[:1])
	ft.c <- time.Now()
	<-resolved
	pendingMu.Lock()
	gotPending := pending
	pendingMu.Unlock()
	if !equalStrings(gotPending, []string{"http://10.0.0.1:8080"}) {
		t.Fatalf("pending set = %v, want the set of the first poll", gotPending)
	}
	resolver.setAddrs(both)
	ft.c <- time.Now()
	<-resolved
	resolver.setAddrs(both[:1])
	ft.c <- time.Now()
	<-resolved
	resolver.setAddrs(both)
	ft.c <- time.Now()
	<-resolved
	ft.c <- time.Now()
	<-resolved
	if got := changes.all(); len(got) != 1 {
		t.Fatalf("a flap called the change hook: %v", got)
	}
}

func TestAFailedPollDoesNotBreakAPendingSet(t *testing.T) {
	resolver := &fakeResolver{}
	both := []net.IPAddr{{IP: net.ParseIP("10.0.0.1")}, {IP: net.ParseIP("10.0.0.2")}}
	resolver.setAddrs(both)
	ft := newFakeTicker()
	c := newTestDNSCluster(resolver, ft)
	resolved := make(chan struct{}, 1)
	c.afterResolve = func() { resolved <- struct{}{} }
	var changes changeLog
	c.OnChange(changes.add)
	c.Start()
	defer c.Close()
	<-resolved

	resolver.setAddrs(both[:1])
	ft.c <- time.Now()
	<-resolved
	resolver.setErr(net.UnknownNetworkError("down"))
	ft.c <- time.Now()
	<-resolved
	resolver.setAddrs(both[:1])
	ft.c <- time.Now()
	<-resolved
	if got := changes.all(); len(got) != 2 {
		t.Fatalf("changes = %v, want the change to be confirmed after the failed poll", got)
	}
}

func TestOnUnchangedRunsAtEachPollThatGivesTheConfirmedSetAgain(t *testing.T) {
	resolver := &fakeResolver{}
	both := []net.IPAddr{{IP: net.ParseIP("10.0.0.1")}, {IP: net.ParseIP("10.0.0.2")}}
	resolver.setAddrs(both)
	ft := newFakeTicker()
	c := newTestDNSCluster(resolver, ft)
	resolved := make(chan struct{}, 1)
	c.afterResolve = func() { resolved <- struct{}{} }
	var mu sync.Mutex
	var calls int
	c.OnUnchanged(func([]string) {
		mu.Lock()
		defer mu.Unlock()
		calls++
	})
	count := func() int {
		mu.Lock()
		defer mu.Unlock()
		return calls
	}
	c.Start()
	defer c.Close()
	<-resolved
	if count() != 0 {
		t.Fatalf("the first poll called the hook %d times, want 0: it confirms a new set", count())
	}

	ft.c <- time.Now()
	<-resolved
	if count() != 1 {
		t.Fatalf("a poll with the same set called the hook %d times, want 1", count())
	}

	resolver.setAddrs(both[:1])
	ft.c <- time.Now()
	<-resolved
	if count() != 1 {
		t.Fatalf("a poll with a pending set called the hook: %d calls, want 1", count())
	}
	resolver.setAddrs(both)
	ft.c <- time.Now()
	<-resolved
	if count() != 2 {
		t.Fatalf("a poll that took the pending set back called the hook %d times, want 2", count())
	}
}

func checkEmptySetNeedsTwoPolls(t *testing.T, resolver *fakeResolver, ft *fakeTicker, resolved chan struct{}, first *changeLog) {
	t.Helper()
	resolver.setAddrs(nil)
	ft.c <- time.Now() // an empty set needs a second poll too
	<-resolved
	if got := first.all(); len(got) != 2 {
		t.Fatalf("one poll with an empty set called the hook: %v", got)
	}
	ft.c <- time.Now()
	<-resolved
	if got := first.all(); len(got) != 3 || len(got[2].new) != 0 {
		t.Fatalf("changes = %v, want a third change to the empty set", got)
	}
}
