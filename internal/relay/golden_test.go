package relay

import (
	"encoding/hex"
	"reflect"
	"testing"
)

// The same hex strings are in web/src/relay/frames.test.ts. Both sides must keep them equal.
func TestGoldenClientFrames(t *testing.T) {
	cases := []struct {
		name string
		hex  string
		want any
	}{
		{
			"join", "010103746f6b026d6401026162026931ac0207" + "02763101",
			&joinFrame{version: protocolVersion, token: "tok", editor: "md", schema: 1, epoch: "ab", instance: "i1", next: 300, counter: 7, hostVersion: "v1", unsaved: true},
		},
		{"update", "0202820103010203", &updateFrame{gen: 2, seq: 130, update: []byte{1, 2, 3}}},
		{"update max seq", "0201ffffffffffffff0f00", &updateFrame{gen: 1, seq: maxUint, update: []byte{}}},
		{"awareness", "030109", &awarenessFrame{data: []byte{9}}},
		{"seeded", "0405", &seededFrame{gen: 5}},
		{"snapshot", "0501f40302" + "0708", &snapshotFrame{gen: 1, k: 500, state: []byte{7, 8}}},
		{"ping", "0603", &pingFrame{nonce: 3}},
		{"client error", "07010201" + "78", &clientErrorFrame{code: 1, index: 2, message: "x"}},
	}
	for _, c := range cases {
		raw, err := hex.DecodeString(c.hex)
		if err != nil {
			t.Fatal(err)
		}
		got, err := decodeClientFrame(raw)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestGoldenServerFrames(t *testing.T) {
	cases := []struct {
		name string
		hex  string
		got  []byte
	}{
		{"welcome", "200102696e03016502" + "0107" + "01", encodeWelcome(true, "in", 3, "e", stateLive, true, 7, true)},
		{"reset", "2104016501", encodeReset(4, "e", stateWaiting)},
		{"state", "22070105", append(stateHead(7, 1), 5)},
		{"entry", "2381010206" + "06", append(entryHead(129, 2), 6, 6)},
		{"synced", "2409", encodeSynced(9)},
		{"ack", "25800105", encodeAck(128, 5)},
		{"stored", "2c038101", encodeStored(3, 129)},
		{"awareness", "260100", encodeServerAwareness([]byte{0})},
		{"seed request", "270201", encodeSeedRequest(2, seedFromRestore)},
		{"snapshot request", "2802d804", encodeSnapshotRequest(2, 600)},
		{"role", "2901", encodeRole(true)},
		{"event", "2a016e027b7d", encodeEvent("n", []byte("{}"))},
		{"pong", "2b05", encodePong(5)},
	}
	for _, c := range cases {
		if got := hex.EncodeToString(c.got); got != c.hex {
			t.Errorf("%s: %s, want %s", c.name, got, c.hex)
		}
	}
}
