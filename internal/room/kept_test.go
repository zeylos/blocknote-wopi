package room

import (
	"bytes"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
)

func TestDocsSaveKeepsAnAssetThatTheHostFileHoldsAndTheRulesRefuse(t *testing.T) {
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`)
	kept := docsfile.Asset{ID: docsfile.AssetID(svg), Ext: "svg", Data: svg, Kept: true}
	client := newFakeClient()
	client.hostFile = hostArchive(t, docWith(kept.ID), kept)
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	mustPutDocument(t, m, docWith(kept.ID)+" ")
	m.evaluateAll()

	if client.putCount() != 1 {
		t.Fatalf("putCount = %d, want 1", client.putCount())
	}
	doc := unpack(t, client.lastPut().body)
	if len(doc.Assets) != 1 || doc.Assets[0].ID != kept.ID || !doc.Assets[0].Kept || !bytes.Equal(doc.Assets[0].Data, svg) {
		t.Fatalf("archive assets = %+v, want the kept SVG unchanged", doc.Assets)
	}
	if _, ok := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)).Get(kept.ID); ok {
		t.Fatal("the store serves a kept asset")
	}
}
