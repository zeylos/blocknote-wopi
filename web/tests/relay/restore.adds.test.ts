import { expect, test } from "vitest";
import * as Y from "yjs";
import { addsToDoc } from "../../src/relay/pack";
import { rng } from "../helpers/doc";

// The diff rule of onSynced: diff = encodeStateAsUpdate(local, stateVector(scratch)); send it only when addsToDoc(scratch, diff).
function diffAdds(local: Y.Doc, scratch: Y.Doc): boolean {
  const diff = Y.encodeStateAsUpdate(local, Y.encodeStateVector(scratch));
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(scratch));
  return addsToDoc(copy, diff);
}

function pair(): { a: Y.Doc; b: Y.Doc } {
  const a = new Y.Doc();
  a.clientID = 1;
  a.getText("t").insert(0, "hello world");
  a.getXmlFragment("x").insert(0, [new Y.XmlText("para")]);
  const b = new Y.Doc();
  b.clientID = 2;
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  return { a, b };
}

test("a delete inside a struct that the scratch holds under another split is detected", () => {
  const { a, b } = pair();
  b.getText("t").insert(5, ",");
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  a.getText("t").delete(2, 6);
  expect(diffAdds(a, b)).toBe(true);
});

test("a format with no new text is detected", () => {
  const { a, b } = pair();
  a.getText("t").format(0, 5, { bold: true });
  expect(diffAdds(a, b)).toBe(true);
});

test("a delete that the scratch already holds is not sent", () => {
  const { a, b } = pair();
  a.getText("t").delete(0, 3);
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  expect(diffAdds(a, b)).toBe(false);
});

test("property: the rule never drops a diff that changes the merged document", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const rand = rng(seed);
    const { a, b } = pair();
    const docs = [a, b];
    for (let i = 0; i < 12; i++) {
      const d = docs[Math.floor(rand() * 2)]!;
      const t = d.getText("t");
      const r = rand();
      if (r < 0.4) t.insert(Math.floor(rand() * (t.length + 1)), `s${i}`);
      else if (r < 0.7 && t.length > 1) t.delete(Math.floor(rand() * (t.length - 1)), 1 + Math.floor(rand() * 2));
      else if (t.length > 2) t.format(0, 1 + Math.floor(rand() * (t.length - 1)), { bold: rand() < 0.5 ? true : null });
      if (rand() < 0.3) Y.applyUpdate(docs[0]!, Y.encodeStateAsUpdate(docs[1]!));
      if (rand() < 0.3) Y.applyUpdate(docs[1]!, Y.encodeStateAsUpdate(docs[0]!));
    }
    const adds = diffAdds(a, b);
    const merged = new Y.Doc();
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(b));
    const before = JSON.stringify(merged.getText("t").toDelta());
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    const after = JSON.stringify(merged.getText("t").toDelta());
    if (!adds) expect(after, `seed ${seed}`).toBe(before);
  }
});
