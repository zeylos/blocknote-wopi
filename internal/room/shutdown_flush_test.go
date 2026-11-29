package room

import (
	"context"
	"io"
	"sync"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

// slowPutClient blocks each PutFile of one WOPISrc until release closes or ctx ends.
type slowPutClient struct {
	*fakeClient
	slowSrc string
	entered chan struct{}
	once    sync.Once
	release chan struct{}

	mu   sync.Mutex
	puts map[string][]string
}

func newSlowPutClient(slowSrc string) *slowPutClient {
	return &slowPutClient{
		fakeClient: newFakeClient(), slowSrc: slowSrc, entered: make(chan struct{}), release: make(chan struct{}), puts: map[string][]string{},
	}
}

func (c *slowPutClient) PutFile(ctx context.Context, src, token, lock string, body []byte) (string, error) {
	if src == c.slowSrc {
		c.once.Do(func() { close(c.entered) })
		select {
		case <-c.release:
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	c.mu.Lock()
	c.puts[src] = append(c.puts[src], string(body))
	c.mu.Unlock()
	return c.fakeClient.PutFile(ctx, src, token, lock, body)
}

func (c *slowPutClient) GetFile(ctx context.Context, src, token string, limit ...int64) (io.ReadCloser, string, error) {
	return c.fakeClient.GetFile(ctx, src, token, limit...)
}

func (c *slowPutClient) last(src string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if p := c.puts[src]; len(p) > 0 {
		return p[len(p)-1]
	}
	return ""
}

func (c *slowPutClient) count(src string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.puts[src])
}

const (
	flushSrcA = "https://drive.example/wopi/files/f-a"
	flushSrcB = "https://drive.example/wopi/files/f-b"
)

// startedWithSlowRoomA starts a loop with a room A whose first save does not end. With withB, a room B
// holds a pushed document that the throttle keeps back.
func startedWithSlowRoomA(t *testing.T, withB bool) (*Manager, *slowPutClient) {
	t.Helper()
	client := newSlowPutClient(flushSrcA)
	clock := newFakeClock(time.Unix(0, 0))
	m := NewManager(client, Config{}, clock, WithPollInterval(5*time.Millisecond))
	m.Start()
	if withB {
		observe(m, flushSrcB, "f-b", "bob", "tok-b", true, clock.Now().Add(time.Hour))
		if err := m.PutDocument(flushSrcB, []byte("b-1"), fileapi.DocumentMeta{UserID: "bob"}); err != nil {
			t.Fatal(err)
		}
		deadline := time.After(2 * time.Second)
		for client.last(flushSrcB) != "b-1" {
			select {
			case <-deadline:
				t.Fatal("room B made no first save")
			case <-time.After(time.Millisecond):
			}
		}
		// The save throttle holds b-2: the fake clock does not move.
		if err := m.PutDocument(flushSrcB, []byte("b-2"), fileapi.DocumentMeta{UserID: "bob"}); err != nil {
			t.Fatal(err)
		}
	}
	observe(m, flushSrcA, "f-a", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	if err := m.PutDocument(flushSrcA, []byte("a-1"), fileapi.DocumentMeta{UserID: "alice"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-client.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("room A made no save")
	}
	return m, client
}

func TestShutdownFlushesARoomWhileAnotherRoomSaves(t *testing.T) {
	m, client := startedWithSlowRoomA(t, true)

	result := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		result <- m.Shutdown(ctx)
	}()
	deadline := time.After(time.Second)
	for client.last(flushSrcB) != "b-2" {
		select {
		case <-deadline:
			t.Fatal("the flush saved no room within 1 s: it waited for the pass of room A")
		case <-time.After(time.Millisecond):
		}
	}
	close(client.release)
	if err := <-result; err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
}

func TestShutdownGivesAnErrorForARoomWhoseSaveDoesNotEndInTheBound(t *testing.T) {
	m, client := startedWithSlowRoomA(t, true)
	defer close(client.release)

	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if err := m.Shutdown(ctx); err == nil {
		t.Fatal("Shutdown() error = nil, want the flush that left room A unsaved")
	}
	if got := client.last(flushSrcB); got != "b-2" {
		t.Fatalf("last save of room B = %q, want b-2", got)
	}
}

func TestShutdownWaitsForTheSaveInFlightAndSavesAgainWhenTheRoomIsDirty(t *testing.T) {
	m, client := startedWithSlowRoomA(t, false)

	result := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		result <- m.Shutdown(ctx)
	}()
	<-m.stopCh
	// The flush starts and waits for the save of room A.
	time.Sleep(50 * time.Millisecond)
	if err := m.PutDocument(flushSrcA, []byte("a-2"), fileapi.DocumentMeta{UserID: "alice"}); err != nil {
		t.Fatal(err)
	}
	close(client.release)

	if err := <-result; err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	if got := client.last(flushSrcA); got != "a-2" {
		t.Fatalf("last save of room A = %q after %d saves, want a-2: the flush must save again after the save in flight", got, client.count(flushSrcA))
	}
}
