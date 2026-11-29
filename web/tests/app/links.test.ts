import { afterEach, describe, expect, it, vi } from "vitest";
import { isOpenableLink, openLink } from "../../src/app/links";

describe("isOpenableLink", () => {
  it("accepts an absolute http, https, or mailto address", () => {
    for (const href of ["http://example.org/a", "https://example.org/a?b=1#c", "HTTPS://EXAMPLE.ORG", "mailto:a@example.org", " https://example.org "]) {
      expect(isOpenableLink(href), href).toBe(true);
    }
  });

  it("refuses an empty, fragment, relative, or other address", () => {
    for (const href of [null, "", "#top", "#", "/path", "page.html", "../up", "//example.org/x", "javascript:alert(1)", "data:text/html,x", "ftp://example.org", "file:///etc/passwd", "tel:123", "blob:x", "http:", "https://"]) {
      expect(isOpenableLink(href), String(href)).toBe(false);
    }
  });
});

describe("openLink", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("opens a permitted address with no opener and no referrer", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    expect(openLink(" https://example.org/a ")).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://example.org/a", "_blank", "noopener,noreferrer");
  });

  it("does nothing for another address", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    for (const href of [null, undefined, "", "#a", "./a.md", "ftp://example.org", "tel:1", "javascript:alert(1)"]) expect(openLink(href), String(href)).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});
