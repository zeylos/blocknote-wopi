package relay

import "testing"

func TestProtocolVersionIsOne(t *testing.T) {
	if protocolVersion != 1 {
		t.Fatalf("protocolVersion = %d, want 1", protocolVersion)
	}
}

func TestJoinOfAnotherVersionGets4426BeforeTheOtherFieldsAreRead(t *testing.T) {
	h := newHarness(t, nil)
	for _, v := range []uint64{0, protocolVersion + 1, protocolVersion + 2} {
		c := h.dialRaw()
		c.user = "v"
		c.send(appendUint(appendUint(nil, typeJoin), v))
		c.start().wantClose(statusTooOld)
	}
}
