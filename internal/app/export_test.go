package app

import (
	"net/http"
	"testing"

	"github.com/zeylos/blocknote-wopi/internal/peers"
	"github.com/zeylos/blocknote-wopi/internal/room"
)

// SetWOPIHTTPClient routes the WOPI calls of the next NewServer to c.
func SetWOPIHTTPClient(t testing.TB, c *http.Client) {
	wopiHTTPClient = c
	t.Cleanup(func() { wopiHTTPClient = nil })
}

// SetBeforeReseedHook runs fn in the reload path before the relay reseeds.
func SetBeforeReseedHook(t testing.TB, fn func(fileID string)) {
	beforeReseedHook = fn
	t.Cleanup(func() { beforeReseedHook = nil })
}

// SetRoomManagerHook runs fn on the room Manager of the next NewServer.
func SetRoomManagerHook(t testing.TB, fn func(*room.Manager)) {
	newRoomManagerHook = fn
	t.Cleanup(func() { newRoomManagerHook = nil })
}

// SetPeerTransport routes the forwarded requests of the next NewServer through rt.
func SetPeerTransport(t testing.TB, rt http.RoundTripper) {
	peerTransport = rt
	t.Cleanup(func() { peerTransport = nil })
}

// SetPeerOptions gives opts to the peer cluster of the next NewServer.
func SetPeerOptions(t testing.TB, opts ...peers.Option) {
	peerExtraOptions = opts
	t.Cleanup(func() { peerExtraOptions = nil })
}
