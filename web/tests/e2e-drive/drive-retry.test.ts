import { afterEach, describe, expect, it, vi } from "vitest";
import { DriveUser, retryOn500 } from "../../e2e-drive/drive";

const answer = (status: number, body = "{}") => new Response(body, { status });

describe("retryOn500", () => {
  it("calls again after a 500 and returns the first other answer", async () => {
    const send = vi.fn().mockResolvedValueOnce(answer(500)).mockResolvedValueOnce(answer(500)).mockResolvedValueOnce(answer(200));
    expect((await retryOn500(send, { pauseMs: 1 })).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("stops after three calls and returns the last 500", async () => {
    const send = vi.fn().mockResolvedValue(answer(500));
    expect((await retryOn500(send, { pauseMs: 1 })).status).toBe(500);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("does not repeat a call that gets 404 or 409", async () => {
    for (const status of [404, 409, 201]) {
      const send = vi.fn().mockResolvedValue(answer(status));
      await retryOn500(send, { pauseMs: 1 });
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
});

describe("the REST helper of Drive", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function loggedIn(fetchMock: ReturnType<typeof vi.fn>): Promise<DriveUser> {
    vi.stubGlobal("fetch", fetchMock);
    // The login makes two calls, so a fresh answer list serves them.
    fetchMock.mockResolvedValueOnce(answer(200, "null")).mockResolvedValueOnce(answer(200, '{"id":"u1"}'));
    return DriveUser.login("x");
  }

  it("repeats a read and the login after a 500, and uses no pause that is too long", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(answer(500)).mockResolvedValueOnce(answer(200, "null")).mockResolvedValueOnce(answer(500)).mockResolvedValueOnce(answer(200, '{"id":"u1"}'));
    vi.stubGlobal("fetch", fetchMock);
    const user = await DriveUser.login("x");
    expect(user.id).toBe("u1");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("repeats a call that creates the item and a call that ends the upload", async () => {
    const fetchMock = vi.fn();
    const user = await loggedIn(fetchMock);
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(answer(500)).mockResolvedValueOnce(answer(201, '{"id":"i1","policy":"http://localhost:9/put"}'));
    fetchMock.mockResolvedValueOnce(answer(200, "")); // the storage PUT
    fetchMock.mockResolvedValueOnce(answer(500)).mockResolvedValueOnce(answer(200, "{}"));
    const item = await user.upload("a.docs", "é");
    expect(item.id).toBe("i1");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)).toEqual({ type: "file", filename: "a.docs", size: 2 });
    expect(fetchMock.mock.calls[2]![1].body).toEqual(Buffer.from("é", "utf8"));
  });

  it("does not end the upload when the storage refuses the bytes", async () => {
    const fetchMock = vi.fn();
    const user = await loggedIn(fetchMock);
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(answer(201, '{"id":"i1","policy":"http://localhost:9/put"}')).mockResolvedValueOnce(answer(403, "no"));
    await expect(user.upload("a.docs", "x")).rejects.toThrow(/403/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not repeat a share after a 500", async () => {
    const fetchMock = vi.fn();
    const user = await loggedIn(fetchMock);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(answer(500, "fail"));
    await expect(user.share({ id: "i1", filename: "a" }, user, "reader")).rejects.toThrow(/500/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toEqual({ user_id: "u1", role: "reader" });
  });
});
