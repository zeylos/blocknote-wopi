import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownProfile } from "../../src/profiles/markdown";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function load() {
  const posted: unknown[] = [];
  const scope: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(message: unknown): void } = {
    onmessage: null,
    postMessage: (message) => posted.push(message),
  };
  vi.stubGlobal("self", scope);
  await import("../../src/app/parse/parse.worker");
  return { scope, posted };
}

describe("the parse worker script", () => {
  it("answers a request with the same result as a direct parse", async () => {
    const { scope, posted } = await load();
    const bytes = new TextEncoder().encode("# T\n\nSome *text* with a [link](https://example.org/).\n\n- a\n- b\n");
    scope.onmessage?.({ data: { profileId: "md", bytes } });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual(markdownProfile.parse(bytes));
    expect((posted[0] as { blocks: unknown[] }).blocks.length).toBeGreaterThan(2);
  });

  it("answers a refusal of the profile", async () => {
    const { scope, posted } = await load();
    scope.onmessage?.({ data: { profileId: "md", bytes: new Uint8Array([0xff]) } });
    expect(posted[0]).toMatchObject({ ok: false, error: { code: "not-utf8" } });
  });

  it("answers an internal refusal for a profile with no parser", async () => {
    const { scope, posted } = await load();
    scope.onmessage?.({ data: { profileId: "spreadsheet", bytes: new Uint8Array() } });
    expect(posted[0]).toMatchObject({ ok: false, error: { code: "internal" } });
  });
});

describe("the parse worker script with a check", () => {
  it("answers the parse first and the check second", async () => {
    const { scope, posted } = await load();
    const bytes = new TextEncoder().encode("| a |\n|:--|\n| 1 |\n");
    scope.onmessage?.({ data: { profileId: "md", bytes, check: true } });
    expect(posted).toHaveLength(2);
    expect(posted[0]).toEqual(markdownProfile.parse(bytes));
    expect(posted[1]).toEqual({ check: markdownProfile.check!(bytes) });
    expect(posted[1]).toMatchObject({ check: { class: "mild" } });
  });

  it("answers no check unless the request asks for it, and none for a refusal", async () => {
    const { scope, posted } = await load();
    scope.onmessage?.({ data: { profileId: "md", bytes: new TextEncoder().encode("a\n") } });
    scope.onmessage?.({ data: { profileId: "md", bytes: new Uint8Array([0xff]), check: true } });
    expect(posted).toHaveLength(2);
  });

  it("parses the file one time and the saved text one time", async () => {
    const parsed: string[] = [];
    vi.doMock("../../src/profiles/markdown/remark", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/profiles/markdown/remark")>();
      return { ...actual, parseMarkdown: (text: string) => (parsed.push(text), actual.parseMarkdown(text)) };
    });
    const { scope, posted } = await load();
    const text = "# T\n\n* a\n* b\n";
    scope.onmessage?.({ data: { profileId: "md", bytes: new TextEncoder().encode(text), check: true } });
    expect(posted).toHaveLength(2);
    expect(parsed).toEqual([text, "# T\n\n- a\n- b\n"]);
    vi.doUnmock("../../src/profiles/markdown/remark");
  });

  it("answers `unchecked` when the check throws, after the parse", async () => {
    vi.doMock("../../src/profiles/parsers", () => ({
      parsers: {
        md: {
          checks: true,
          run: () => ({
            result: { ok: true, blocks: [], meta: {} },
            check: () => {
              throw new Error("boom");
            },
          }),
        },
      },
    }));
    const { scope, posted } = await load();
    scope.onmessage?.({ data: { profileId: "md", bytes: new Uint8Array(), check: true } });
    expect(posted).toEqual([{ ok: true, blocks: [], meta: {} }, { check: { class: "unchecked", reason: "failed" } }]);
    vi.doUnmock("../../src/profiles/parsers");
  });
});
