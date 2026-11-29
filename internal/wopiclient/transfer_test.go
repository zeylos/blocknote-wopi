package wopiclient

import (
	"context"
	"net/http"
	"testing"
	"time"
)

func TestTransferTimeoutGrowsWithTheSize(t *testing.T) {
	for _, tc := range []struct {
		size int64
		want time.Duration
	}{
		{-1, 30 * time.Second},
		{-2 << 20, 30 * time.Second},
		{0, 30 * time.Second},
		{1, 31 * time.Second},
		{1 << 20, 31 * time.Second},
		{1<<20 + 1, 32 * time.Second},
		{100 << 20, 130 * time.Second},
	} {
		if got := TransferTimeout(tc.size); got != tc.want {
			t.Errorf("TransferTimeout(%d) = %v, want %v", tc.size, got, tc.want)
		}
	}
}

func TestLongTransferPicksTheBulkClient(t *testing.T) {
	c := New(nil, nil, nil)
	if c.http.Timeout != 60*time.Second || c.bulk.Timeout != 0 {
		t.Fatalf("default client timeouts = %v and %v, want 60s and 0", c.http.Timeout, c.bulk.Timeout)
	}
	if v, _ := WithLongTransfer(context.Background()).Value(longTransferKey{}).(bool); !v {
		t.Fatal("WithLongTransfer did not mark the context")
	}

	used := map[string]string{}
	client := func(name string) *http.Client {
		return &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			used[name] = "yes"
			return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: http.NoBody}, nil
		})}
	}
	c.http, c.bulk = client("http"), client("bulk")
	long := WithLongTransfer(context.Background())
	calls := map[string]func(context.Context) error{
		"GetFile":       func(ctx context.Context) error { _, _, err := c.GetFile(ctx, "http://h/f", "t"); return err },
		"PutFile":       func(ctx context.Context) error { _, err := c.PutFile(ctx, "http://h/f", "t", "", nil); return err },
		"CheckFileInfo": func(ctx context.Context) error { _, err := c.CheckFileInfo(ctx, "http://h/f", "t"); return err },
	}
	for name, call := range calls {
		want := "bulk"
		if name == "CheckFileInfo" {
			want = "http"
		}
		clear(used)
		_ = call(long)
		if len(used) != 1 || used[want] == "" {
			t.Errorf("%s with a long transfer used %v, want only %s", name, used, want)
		}
		if name == "CheckFileInfo" {
			continue
		}
		clear(used)
		_ = call(context.Background())
		if len(used) != 1 || used["http"] == "" {
			t.Errorf("%s without a long transfer used %v, want only http", name, used)
		}
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
