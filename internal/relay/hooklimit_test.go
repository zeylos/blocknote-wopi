package relay

import (
	"fmt"
	"testing"
	"time"
)

func TestHookLimiterLetsSixCallsPassInOneWindow(t *testing.T) {
	var l hookLimiter
	now := time.Unix(1000, 0)
	for i := range 6 {
		if !l.allow("k", now.Add(time.Duration(i)*time.Second)) {
			t.Fatalf("call %d refused, want it to pass", i+1)
		}
	}
	if l.allow("k", now.Add(30*time.Second)) {
		t.Fatal("call 7 in the window passed, want a refusal")
	}
	if !l.allow("other", now.Add(30*time.Second)) {
		t.Fatal("another key refused, want its own count")
	}
}

func TestHookLimiterCountsASlidingWindow(t *testing.T) {
	var l hookLimiter
	now := time.Unix(1000, 0)
	for i := range 6 {
		l.allow("k", now.Add(time.Duration(i)*time.Second))
	}
	if l.allow("k", now.Add(time.Minute-time.Second)) {
		t.Fatal("a call before the oldest one left the window passed")
	}
	if !l.allow("k", now.Add(time.Minute)) {
		t.Fatal("a call after the window refused")
	}
	if l.allow("k", now.Add(time.Minute)) {
		t.Fatal("a second call at once passed: the next call is still in the window")
	}
}

func TestHookLimiterDropsOldEntriesAndRefusesNewKeysOnlyWhenFullOfLiveOnes(t *testing.T) {
	var l hookLimiter
	now := time.Unix(1000, 0)
	for i := range 16384 {
		if !l.allow(fmt.Sprint(i), now) {
			t.Fatalf("key %d refused before the table was full", i)
		}
	}
	if l.allow("new", now.Add(time.Second)) {
		t.Fatal("a new key passed in a table full of live entries")
	}
	if !l.allow("new", now.Add(time.Minute)) {
		t.Fatal("a new key refused after the old entries left the window")
	}
	if n := len(l.entries); n != 1 {
		t.Fatalf("the table holds %d entries after the sweep, want 1", n)
	}
}

func TestJoinsOfOneSessionAboveTheHookLimitAreRefusedWithNoCheck(t *testing.T) {
	h, f := restoreHarness(t, nil)
	for i := range hookCallLimit + 2 {
		c := h.claim("x", e1, "stale", false)
		w := expect[sWelcome](c)
		if w.restore || w.epoch == e1 {
			t.Fatalf("JOIN %d: WELCOME %+v, want no restore", i+1, w)
		}
		c.close()
		h.waitState("f", "solo")
	}
	if n := len(f.calls()); n != hookCallLimit {
		t.Fatalf("the check ran %d times for 8 JOINs of one user, want %d", n, hookCallLimit)
	}
	y := h.claim("y", e1, "stale", false)
	expect[sWelcome](y)
	if n := len(f.calls()); n != hookCallLimit+1 {
		t.Fatalf("the check ran %d times after a JOIN of another user, want %d", n, hookCallLimit+1)
	}
}

func TestHookLimitKeepsASessionThatIsAboveItAsAPageWithNoClaim(t *testing.T) {
	h, f := restoreHarness(t, nil)
	for range hookCallLimit {
		c := h.claim("x", e1, "stale", false)
		expect[sWelcome](c)
		c.close()
		h.waitState("f", "solo")
	}
	c := h.claim("x", e1, "ok-V1", false)
	w := expect[sWelcome](c)
	if w.restore || w.epoch == e1 || w.state != 1 || !w.canWrite {
		t.Fatalf("WELCOME %+v, want a writer with no restore that joined", w)
	}
	if n := len(f.calls()); n != hookCallLimit {
		t.Fatalf("the check ran %d times, want %d", n, hookCallLimit)
	}
}

func TestHookLimitIsForOneSessionAndOneFile(t *testing.T) {
	h, f := restoreHarness(t, nil)
	o := func(file string) joinOpts {
		return joinOpts{token: file + ";x;x;w;3600000;;s1", epoch: e1, instance: "old", next: 3, hostVersion: "stale"}
	}
	for range hookCallLimit {
		c := h.connectOpts(o("f"), "x")
		expect[sWelcome](c)
		c.close()
		h.waitState("f", "solo")
	}
	c := h.connectOpts(o("g"), "x")
	expect[sWelcome](c)
	if n := len(f.calls()); n != hookCallLimit+1 {
		t.Fatalf("the check ran %d times, want one more for the other file", n)
	}
}
