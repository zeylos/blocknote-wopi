// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("App start", () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
  });

  function render(config: Parameters<typeof App>[0]["config"]): HTMLElement {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<App config={config} />));
    return host;
  }

  const base = { fileId: "f1", fileName: "notes.md", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" };

  it("shows a message for a page with no session", () => {
    expect(render({}).querySelector('[data-testid="no-session"]')?.textContent).toContain("No session");
  });

  it("shows a message when the configuration has no session token", () => {
    expect(render({ ...base, editor: "md", sessionToken: "" }).querySelector('[data-testid="no-session"]')).not.toBeNull();
  });

  it("selects the profile with the editor of the configuration and not with the file name", () => {
    const el = render({ ...base, editor: "spreadsheet" });
    expect(el.querySelector('[data-testid="unknown-editor"]')?.textContent).toContain('"spreadsheet"');
  });

  it("shows the no-session page for a configuration that readLaunchConfig could not read", async () => {
    const { readLaunchConfig } = await import("../config");
    const doc = document.implementation.createHTMLDocument("t");
    doc.body.innerHTML = '<script type="application/json" id="mw-config">{oops</script>';
    expect(render(readLaunchConfig(doc)).querySelector('[data-testid="no-session"]')).not.toBeNull();
  });

  it("shows a message for a configuration with no editor", () => {
    expect(render({ ...base }).querySelector('[data-testid="unknown-editor"]')).not.toBeNull();
  });
});
