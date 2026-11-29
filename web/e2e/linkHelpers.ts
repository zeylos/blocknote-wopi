import type { Page } from "@playwright/test";
import { expect } from "./fixtures";

type Opened = [url: unknown, target: unknown, features: unknown][];

export interface Address {
  id: string;
  href: string;
  permitted: boolean;
}

// The page records each call and does not open a tab, so a test sees what the product asks for.
export async function recordOpen(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const calls: unknown[][] = [];
    (window as unknown as { __opened: unknown[][] }).__opened = calls;
    window.open = (...args: unknown[]) => {
      calls.push(args);
      return null;
    };
  });
}

export const opened = (page: Page) => page.evaluate(() => (window as unknown as { __opened: Opened }).__opened);

export function watchTabs(page: Page): Page[] {
  const tabs: Page[] = [];
  page.context().on("page", (tab) => tabs.push(tab));
  return tabs;
}

export function expectOpened(calls: Opened, href: string, count: number): void {
  expect(calls).toHaveLength(count);
  for (const [url, target, features] of calls) {
    expect(url).toBe(href);
    expect(target).toBe("_blank");
    expect(String(features)).toMatch(/noopener/);
    expect(String(features)).toMatch(/noreferrer/);
  }
}

export interface Target {
  click: (options?: { modifiers?: ("Control" | "Meta" | "Shift")[]; button?: "middle" }) => Promise<void>;
  enter: () => Promise<void>;
}

/** Follows the link by each way and checks the calls of `window.open`, the new tabs, and the address. Enter opens only in a view that is not editable. */
export async function exerciseLink(page: Page, tabs: Page[], address: Address, target: Target, enterOpens: boolean): Promise<void> {
  const url = page.url();
  let expected = 0;
  const step = async (action: () => Promise<void>, opens: boolean) => {
    await action();
    await page.waitForTimeout(250);
    if (opens && address.permitted) expected++;
    const calls = await opened(page);
    expectOpened(calls, address.href, expected);
    expect(tabs).toHaveLength(0);
    expect(page.url()).toBe(url);
  };
  await step(() => target.click(), true);
  await step(() => target.click({ modifiers: ["Control"] }), true);
  await step(() => target.click({ modifiers: ["Meta"] }), true);
  await step(() => target.click({ modifiers: ["Shift"] }), true);
  await step(() => target.click({ button: "middle" }), true);
  await step(() => target.enter(), enterOpens);
}

