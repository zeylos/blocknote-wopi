package wopitest_test

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

func TestFailNextAnswersTheStatusForNCallsOfOneOperation(t *testing.T) {
	f := newFixture(t, time.Minute)
	src := f.src("f-seeded")
	token := f.host.MintToken("alice", "f-seeded")
	ctx := context.Background()

	f.host.FailNext(wopitest.OpCheckFileInfo, 2, http.StatusServiceUnavailable)
	for i := range 2 {
		var herr wopiclient.HTTPError
		if _, err := f.client.CheckFileInfo(ctx, src, token); !errors.As(err, &herr) || herr.Status != http.StatusServiceUnavailable {
			t.Fatalf("CheckFileInfo call %d: error = %v, want HTTP 503", i+1, err)
		}
	}
	if _, err := f.client.CheckFileInfo(ctx, src, token); err != nil {
		t.Fatalf("CheckFileInfo after the faults: %v", err)
	}

	f.host.FailNext(wopitest.OpCheckFileInfo, 2, http.StatusServiceUnavailable)
	f.host.FailNext(wopitest.OpCheckFileInfo, 0, http.StatusServiceUnavailable)
	if _, err := f.client.CheckFileInfo(ctx, src, token); err != nil {
		t.Fatalf("CheckFileInfo after FailNext with 0 calls: %v", err)
	}
}

func TestFailNextStatusesMapToTheTypedErrors(t *testing.T) {
	f := newFixture(t, time.Minute)
	src := f.src("f-seeded")
	token := f.host.MintToken("alice", "f-seeded")
	ctx := context.Background()

	tests := []struct {
		status int
		check  func(error) bool
	}{
		{http.StatusUnauthorized, func(err error) bool { return errors.As(err, new(wopiclient.ErrNoWriteAccess)) }},
		{http.StatusForbidden, func(err error) bool { return errors.As(err, new(wopiclient.ErrTokenRejected)) }},
		{http.StatusNotFound, func(err error) bool { return errors.As(err, new(wopiclient.ErrNotFound)) }},
		{http.StatusRequestEntityTooLarge, func(err error) bool { return errors.As(err, new(wopiclient.ErrTooLarge)) }},
		{http.StatusInternalServerError, func(err error) bool { return errors.As(err, new(wopiclient.ErrProofRejected)) }},
	}
	for _, tt := range tests {
		f.host.FailNext(wopitest.OpLock, 1, tt.status)
		if err := f.client.Lock(ctx, src, token, "lock-a"); !tt.check(err) {
			t.Errorf("Lock with status %d: error = %v, want the typed error", tt.status, err)
		}
	}
}

func TestFailNextOnlyHitsItsOperation(t *testing.T) {
	f := newFixture(t, time.Minute)
	src := f.src("f-seeded")
	token := f.host.MintToken("alice", "f-seeded")
	ctx := context.Background()

	f.host.FailNext(wopitest.OpRefreshLock, 1, http.StatusServiceUnavailable)
	if err := f.client.Lock(ctx, src, token, "lock-a"); err != nil {
		t.Fatalf("Lock with a fault on RefreshLock: %v", err)
	}
	if err := f.client.RefreshLock(ctx, src, token, "lock-a"); err == nil {
		t.Fatal("RefreshLock succeeded, want the fault")
	}
	if err := f.client.RefreshLock(ctx, src, token, "lock-a"); err != nil {
		t.Fatalf("RefreshLock after the fault: %v", err)
	}
	f.host.FailNext(wopitest.OpUnlock, 1, http.StatusServiceUnavailable)
	if err := f.client.Unlock(ctx, src, token, "lock-a"); err == nil {
		t.Fatal("Unlock succeeded, want the fault")
	}
	f.host.FailNext(wopitest.OpPutFile, 1, http.StatusServiceUnavailable)
	if _, err := f.client.PutFile(ctx, src, token, "lock-a", []byte("x")); err == nil {
		t.Fatal("PutFile succeeded, want the fault")
	}
	f.host.FailNext(wopitest.OpGetFile, 1, http.StatusServiceUnavailable)
	if _, _, err := f.client.GetFile(ctx, src, token); err == nil {
		t.Fatal("GetFile succeeded, want the fault")
	}
}

func TestDelaySlowsOneOperation(t *testing.T) {
	f := newFixture(t, time.Minute)
	src := f.src("f-seeded")
	token := f.host.MintToken("alice", "f-seeded")

	f.host.Delay(wopitest.OpCheckFileInfo, 50*time.Millisecond)
	start := time.Now()
	if _, err := f.client.CheckFileInfo(context.Background(), src, token); err != nil {
		t.Fatalf("CheckFileInfo: %v", err)
	}
	if took := time.Since(start); took < 50*time.Millisecond {
		t.Fatalf("CheckFileInfo took %v, want at least the delay", took)
	}
	f.host.Delay(wopitest.OpCheckFileInfo, 0)
	start = time.Now()
	if _, err := f.client.CheckFileInfo(context.Background(), src, token); err != nil || time.Since(start) >= 50*time.Millisecond {
		t.Fatalf("CheckFileInfo after the delay is cleared: error %v, took %v", err, time.Since(start))
	}
}

func TestForeignLockAndExpire(t *testing.T) {
	f := newFixture(t, time.Minute)
	src := f.src("f-seeded")
	token := f.host.MintToken("alice", "f-seeded")
	ctx := context.Background()

	f.host.SetForeignLock("f-seeded", "other")
	var conflict wopiclient.ErrLockConflict
	if err := f.client.Lock(ctx, src, token, "mine"); !errors.As(err, &conflict) || conflict.CurrentLock != "other" {
		t.Fatalf("Lock under a foreign lock: error = %v, want a conflict with %q", err, "other")
	}
	f.host.ExpireLock("f-seeded")
	if lock, _ := f.host.Lock("f-seeded"); lock != "" {
		t.Fatalf("lock after ExpireLock = %q, want none", lock)
	}
	if err := f.client.RefreshLock(ctx, src, token, "other"); !errors.As(err, &conflict) || conflict.CurrentLock != "" {
		t.Fatalf("RefreshLock after the expiry: error = %v, want a conflict with an empty lock", err)
	}
}

func TestSetCanWriteAndExpireToken(t *testing.T) {
	f := newFixture(t, time.Minute)
	src := f.src("f-seeded")
	token := f.host.MintToken("alice", "f-seeded")
	ctx := context.Background()

	f.host.SetCanWrite("alice", false)
	info, err := f.client.CheckFileInfo(ctx, src, token)
	if err != nil || info.UserCanWrite {
		t.Fatalf("CheckFileInfo: UserCanWrite %v, error %v, want false and no error", info.UserCanWrite, err)
	}
	if err := f.client.Lock(ctx, src, token, "mine"); !errors.As(err, new(wopiclient.ErrNoWriteAccess)) {
		t.Fatalf("Lock without the write right: error = %v, want ErrNoWriteAccess", err)
	}

	f.host.ExpireToken(token)
	if _, err := f.client.CheckFileInfo(ctx, src, token); !errors.As(err, new(wopiclient.ErrTokenRejected)) {
		t.Fatalf("CheckFileInfo with an expired token: error = %v, want ErrTokenRejected", err)
	}
}
