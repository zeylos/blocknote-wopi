package fileapi

import (
	"context"
	"math/rand"
	"sync"
	"testing"
	"time"
)

func TestUploadSlotsEmptyAfterRandomWaitsAndCancels(t *testing.T) {
	var u uploadSlots
	rooms := []string{"a", "b", "c"}
	var wg sync.WaitGroup
	for g := 0; g < 50; g++ {
		wg.Add(1)
		go func(seed int64) {
			defer wg.Done()
			rnd := rand.New(rand.NewSource(seed))
			for i := 0; i < 40; i++ {
				room := rooms[rnd.Intn(3)]
				roomCap := 1 + rnd.Intn(2)
				if seed%5 == 0 {
					if rel := u.acquire(room, roomCap, 3); rel != nil {
						time.Sleep(time.Duration(rnd.Intn(500)) * time.Microsecond)
						rel()
					}
					continue
				}
				ctx, cancel := context.WithTimeout(context.Background(), time.Duration(rnd.Intn(2001))*time.Microsecond)
				rel := u.acquireWait(ctx, room, roomCap, 3)
				cancel()
				if rel != nil {
					time.Sleep(time.Duration(rnd.Intn(300)) * time.Microsecond)
					rel()
				}
			}
		}(int64(g))
	}
	wg.Wait()
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.total != 0 || len(u.perRoom) != 0 || len(u.queue) != 0 {
		t.Fatalf("total=%d perRoom=%v queue=%d", u.total, u.perRoom, len(u.queue))
	}
}

func TestUploadSlotsWaiterOverItsCapDoesNotBlockTheNext(t *testing.T) {
	var u uploadSlots
	// Room b is at its cap of 1. The process cap is 2.
	b1 := u.acquire("b", 1, 2)
	c1 := u.acquire("c", 1, 2)
	bw := make(chan func(), 1)
	go func() { bw <- u.acquireWait(context.Background(), "b", 1, 2) }()
	waitForQueue(&u, 1)
	aw := make(chan func(), 1)
	go func() { aw <- u.acquireWait(context.Background(), "a", 1, 2) }()
	waitForQueue(&u, 2)
	c1()
	select {
	case rel := <-aw:
		if rel == nil {
			t.Fatal("A got nil")
		}
		rel()
	case <-time.After(time.Second):
		t.Fatal("waiter A blocked behind waiter B")
	}
	select {
	case <-bw:
		t.Fatal("B got a slot above its cap")
	default:
	}
	b1()
	if rel := <-bw; rel != nil {
		rel()
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.total != 0 || len(u.perRoom) != 0 || len(u.queue) != 0 {
		t.Fatalf("total=%d perRoom=%v queue=%d", u.total, u.perRoom, len(u.queue))
	}
}
