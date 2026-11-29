package app

import (
	"context"
	"net"
	"net/http"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"

	"github.com/zeylos/blocknote-wopi/internal/peers"
	"github.com/zeylos/blocknote-wopi/internal/proof"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

func TestTwoReplicasProxyTheWebSocketToTheOwner(t *testing.T) {
	rc := startWSReplicas(t)
	t.Run("a client of the other replica joins through the proxy", rc.checkJoinThroughProxy)
	t.Run("a JOIN on the wrong replica closes with 4421", rc.checkWrongReplica)
	t.Run("a second hop is refused before the upgrade", rc.checkSecondHop)
}

type wsReplicas struct {
	serverA, serverB    *relaytest.Server
	fileID, otherFileID string
	mint                func(file, user string) string
}

func startWSReplicas(t *testing.T) *wsReplicas {
	const secret = "a test secret with enough entropy"
	const selfA = "http://10.0.0.1:8080"
	const selfB = "http://10.0.0.2:8080"

	resolver := fixedResolver{addrs: []net.IPAddr{
		{IP: net.ParseIP("10.0.0.1")},
		{IP: net.ParseIP("10.0.0.2")},
	}}
	router := relaytest.NewRouter()
	peerTransport = router
	t.Cleanup(func() { peerTransport = nil })
	peerResolver = resolver
	t.Cleanup(func() { peerResolver = nil })

	staticFS := fstest.MapFS{
		"index.html": {Data: []byte(`<script type="application/json" id="mw-config">{}</script>`)},
	}
	build := func(self string) *relaytest.Server {
		cfg := multiReplicaConfig(t, self, secret)
		proofKeys, err := proof.Load(cfg)
		if err != nil {
			t.Fatalf("proof.Load() error = %v", err)
		}
		srv, err := NewServer(cfg, staticFS, proofKeys)
		if err != nil {
			t.Fatalf("NewServer() error = %v", err)
		}
		t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })
		return relaytest.Serve(t, srv.Handler)
	}
	serverA, serverB := build(selfA), build(selfB)
	router.Add("10.0.0.1:8080", serverA)
	router.Add("10.0.0.2:8080", serverB)

	probe, err := peers.New(peers.Config{DNS: dnsClusterPeers, Self: selfA}, peers.WithResolver(resolver))
	if err != nil {
		t.Fatalf("peers.New(probe) error = %v", err)
	}
	probe.Start()
	t.Cleanup(probe.Close)

	waitUntilProxying(t, router, probe, serverA, selfB, "10.0.0.2:8080")
	waitUntilProxying(t, router, probe, serverB, selfA, "10.0.0.1:8080")

	fileID := findRoomOwnedBy(t, probe, selfA)
	otherFileID := findRoomOwnedBy(t, probe, selfB)

	sessions, err := session.New([]byte(secret))
	if err != nil {
		t.Fatal(err)
	}
	mint := func(file, user string) string {
		tok, err := sessions.Mint(session.MintParams{
			FileID: file, WOPISrc: "https://drive.example/files/" + file, UserID: user, UserName: user,
			CanWrite: true, AccessToken: "wopi-token", ExpiresAt: time.Now().Add(time.Hour),
		})
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}
	return &wsReplicas{serverA: serverA, serverB: serverB, fileID: fileID, otherFileID: otherFileID, mint: mint}
}

func waitUntilProxying(t *testing.T, router *relaytest.Router, probe *peers.Cluster, entry *relaytest.Server, owner, ownerHost string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		before := router.Hits(ownerHost)
		for i := range 200 {
			room := "resolve-probe-" + string(rune('a'+i%26)) + string(rune('a'+i/26))
			if probe.Owner(room) != owner {
				continue
			}
			resp, err := entry.Client.Get("http://relay/api/file?room=" + room)
			if err == nil {
				resp.Body.Close()
			}
			if router.Hits(ownerHost) > before {
				return
			}
			break
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("a replica did not resolve its peers in time")
}

func wsRoomURL(room string) string { return "ws://relay/ws?room=" + room }

func (rc *wsReplicas) checkJoinThroughProxy(t *testing.T) {
	serverA, serverB, fileID, mint := rc.serverA, rc.serverB, rc.fileID, rc.mint
	viaB := relaytest.Dial(t, serverB.Client, wsRoomURL(fileID), "via-b")
	viaB.Join(mint(fileID, "u1"))
	w := relaytest.Expect[relaytest.Welcome](viaB)
	if w.State != relaytest.StateWaiting {
		t.Fatalf("WELCOME %+v, want state waiting", w)
	}
	relaytest.Expect[relaytest.SeedRequest](viaB)
	viaB.Update([]byte("seed"))
	viaB.Seeded()
	relaytest.Wait[relaytest.Synced](viaB, nil)

	viaA := relaytest.Dial(t, serverA.Client, wsRoomURL(fileID), "via-a")
	viaA.Join(mint(fileID, "u2"))
	w = relaytest.Expect[relaytest.Welcome](viaA)
	if w.State != relaytest.StateLive {
		t.Fatalf("second WELCOME %+v, want state live", w)
	}
	if e := relaytest.Wait[relaytest.Entry](viaA, nil); string(e.Update) != "seed" {
		t.Fatalf("replay entry %q, want seed", e.Update)
	}
	relaytest.Wait[relaytest.Synced](viaA, nil)

	viaA.Update([]byte("from-a"))
	if e := relaytest.Wait[relaytest.Entry](viaB, nil); string(e.Update) != "from-a" {
		t.Fatalf("via-b got %q, want from-a", e.Update)
	}
	viaB.Update([]byte("from-b"))
	if e := relaytest.Wait[relaytest.Entry](viaA, nil); string(e.Update) != "from-b" {
		t.Fatalf("via-a got %q, want from-b", e.Update)
	}
}

func (rc *wsReplicas) checkWrongReplica(t *testing.T) {
	serverB, fileID, otherFileID, mint := rc.serverB, rc.fileID, rc.otherFileID, rc.mint
	// The room hint names a file that B owns, so B does not proxy.
	// The token names a file that A owns, so the relay of B refuses it.
	c := relaytest.Dial(t, serverB.Client, wsRoomURL(otherFileID), "wrong")
	c.Join(mint(fileID, "u3"))
	c.WantClose(websocket.StatusCode(4421))
}

func (rc *wsReplicas) checkSecondHop(t *testing.T) {
	serverB, fileID := rc.serverB, rc.fileID
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, resp, err := websocket.Dial(ctx, wsRoomURL(fileID), &websocket.DialOptions{
		HTTPClient: serverB.Client,
		HTTPHeader: http.Header{hopHeaderName: {"1"}},
	})
	if err == nil {
		t.Fatal("the dial succeeded, want a refusal")
	}
	if resp == nil || resp.StatusCode != http.StatusMisdirectedRequest {
		t.Fatalf("response %v, want status 421", resp)
	}
}

const hopHeaderName = "X-Blocknote-Wopi-Hop"
