package relay

import (
	"fmt"
	"testing"
	"time"
)

// The page gave up on socket 2, because its JOIN was late, and joined on socket 3.
// The late JOIN reaches the server after the JOIN of socket 3.
func TestLateJoinOfAnAbandonedSocketDoesNotReplaceTheLiveOne(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.joinSession("f", "a", "s1")
	expect[sSeedRequest](a)
	a.send(encSeeded(a.gen))
	a.replay()
	a.role()

	late := h.dialRaw()
	late.user = "a-late"
	cur := h.connectOpts(joinOpts{token: sessionTok("f", "a", "s1"), counter: 3}, "a")
	expect[sWelcome](cur)
	a.wantClose(statusReplaced)
	cur.replay()
	cur.role()

	late.send(encJoin(joinOpts{version: protocolVersion, token: sessionTok("f", "a", "s1"), editor: "ed", schema: 1, counter: 2}))
	late.start().wantClose(statusReplaced)
	cur.quiet(100 * time.Millisecond)
	if in := h.info("f"); in.Conns != 1 {
		t.Fatalf("info %+v, want the live socket to stay", in)
	}
}

func TestJoinWithTheSameCounterIsRefused(t *testing.T) {
	h := newHarness(t, nil)
	a := h.connectOpts(joinOpts{token: sessionTok("f", "a", "s1"), counter: 5}, "a")
	expect[sWelcome](a)
	expect[sSeedRequest](a)
	b := h.connectOpts(joinOpts{token: sessionTok("f", "a", "s1"), counter: 5}, "a")
	b.wantClose(statusReplaced)
	a.quiet(100 * time.Millisecond)
	if in := h.info("f"); in.Conns != 1 {
		t.Fatalf("info %+v", in)
	}
}

// The replaced connection must leave the room in the same step: presence, seeder, and syncer follow at once.
func TestReplacedConnectionLeavesBeforeTheNewOneJoins(t *testing.T) {
	ev := &recorder{}
	h := newHarness(t, nil, WithRoomEvents(ev))
	a, _ := h.joinSession("f", "a", "s1")
	expect[sSeedRequest](a)
	a.send(encSeeded(a.gen))
	a.replay()
	h.joinSession("f", "a", "s1")
	a.wantClose(statusReplaced)
	eventually(t, "three events", func() bool { return len(ev.list()) >= 3 })
	want := []string{"join f a w", "leave f a true", "join f a w"}
	if got := ev.list(); fmt.Sprint(got[:3]) != fmt.Sprint(want) {
		t.Fatalf("events %v, want %v", got, want)
	}
}
