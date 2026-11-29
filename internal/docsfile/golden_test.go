package docsfile

import (
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

// The hash is the output of the writer for a file with no media. Such a file must stay byte-equal to it.
const goldenNoMediaSHA256 = "8aea213b178c111e42087a8f574d72adb8ec6287bc72c8605f1ad48b8402b19e"

func TestWriteWithNoMediaIsByteEqualToItsGoldenHash(t *testing.T) {
	doc := []byte(`{"format":1,"schema":1,"blocks":[{"type":"image","props":{"url":"asset:` + AssetID(pngBytes(5)) + `"}}]}`)
	archive, err := Write(doc, []Asset{newAsset(t, pngBytes(5)), newAsset(t, pngBytes(9))}, testLimits)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(archive)
	if got := hex.EncodeToString(sum[:]); got != goldenNoMediaSHA256 {
		t.Fatalf("sha256 of the archive = %s, want %s", got, goldenNoMediaSHA256)
	}
}
