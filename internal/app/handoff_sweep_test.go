package app_test

import "testing"

// A DNS flap hides replica 2 for one poll. Replica 1 owns the file in this time, and a page opens a room on it.
// The next poll gives the confirmed set again: no change runs, and the sweep moves the room.
func TestAStrayRoomMovesAtTheNextPollThatGivesTheConfirmedSetAgain(t *testing.T) {
	d := newDuo(t, nil)
	d.handOff()
	d.wantMoved(d.a, d.b)
	d.wantRoomsGone(d.r1)

	d.r1.setPeers(d.url1)
	d.r1.tick()
	d.a.in = d.r1
	d.a.join()
	d.a.waitWelcome()
	if got := len(d.r1.rooms.FileIDs()); got != 1 {
		t.Fatalf("replica 1 holds %d rooms, want the stray room", got)
	}

	d.r1.setPeers(d.url1, d.url2)
	d.r1.tick()
	d.wantMoved(d.a)
	d.wantRoomsGone(d.r1)
	d.wantLockHeld()
}
