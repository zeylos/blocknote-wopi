import { expect, test } from "vitest";
import { fileUrl, relayUrl } from "./index";

test("the URLs follow the scheme of the page", () => {
  expect(relayUrl("https://wopi.example.org", "/ws", "f1")).toBe("wss://wopi.example.org/ws?room=f1");
  expect(relayUrl("http://127.0.0.1:8080", "/ws", "a b")).toBe("ws://127.0.0.1:8080/ws?room=a+b");
  expect(fileUrl("https://wopi.example.org", "/api")).toBe("https://wopi.example.org/api/file");
  expect(fileUrl("http://h:1", "/api/")).toBe("http://h:1/api/file");
});
