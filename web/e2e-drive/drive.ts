// A small client of the Drive REST interface and of its object storage.
// It imports only Node modules, so a script can use it outside Playwright.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const DRIVE_URL = process.env.DRIVE_URL ?? "http://localhost:8071";
export const EDITOR_URL = process.env.EDITOR_URL ?? "http://localhost:8090";

const S3_ENDPOINT = process.env.DRIVE_S3_ENDPOINT_URL ?? "http://localhost:9000";
const S3_BUCKET = process.env.DRIVE_S3_BUCKET ?? "drive-media-storage";
const S3_REGION = process.env.DRIVE_S3_REGION ?? "eu-east-1";
const S3_ACCESS_KEY_ID = process.env.DRIVE_S3_ACCESS_KEY_ID ?? "drive";
const S3_SECRET_ACCESS_KEY = process.env.DRIVE_S3_SECRET_ACCESS_KEY ?? "password";

const COMPOSE_FILE = resolve(import.meta.dirname, "..", "..", "e2e", "compose.yaml");

const hmac = (key: crypto.BinaryLike, message: string): Buffer => crypto.createHmac("sha256", key).update(message, "utf8").digest();
const sha256hex = (message: string): string => crypto.createHash("sha256").update(message, "utf8").digest("hex");

/** SigV4 rule for the encoding of a URI part. */
const awsEncode = (value: string): string =>
  encodeURIComponent(value).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** A presigned URL for the object storage, signed for the host only. Our own test credentials sign it. */
function presign(method: "GET" | "PUT", key: string): string {
  const host = new URL(S3_ENDPOINT).host;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${S3_REGION}/s3/aws4_request`;
  const uri = `/${S3_BUCKET}/${key.split("/").map(awsEncode).join("/")}`;
  const params: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${S3_ACCESS_KEY_ID}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": "60",
    "X-Amz-SignedHeaders": "host",
  };
  const query = Object.keys(params)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k]!)}`)
    .join("&");
  const canonical = [method, uri, query, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonical)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${S3_SECRET_ACCESS_KEY}`, dateStamp), S3_REGION), "s3"), "aws4_request");
  const signature = crypto.createHmac("sha256", signingKey).update(toSign, "utf8").digest("hex");
  return `${S3_ENDPOINT}${uri}?${query}&X-Amz-Signature=${signature}`;
}

function randomToken(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(crypto.randomBytes(64), (b) => alphabet[b % alphabet.length]).join("");
}

export interface DriveItem {
  id: string;
  filename: string;
}

export interface ItemDetail {
  id: string;
  title: string;
  filename: string;
  size: number | null;
  updatedAt: string;
  uploadState: string;
  deletedAt: string | null;
  /** The type that Drive gives to the file, from its name. */
  mimetype: string | null;
}

export interface WopiLaunch {
  launchUrl: string;
  accessToken: string;
  accessTokenTtl: number;
}

const RETRY_TRIES = 3;
const RETRY_PAUSE_MS = 400;

/** Calls `send` again while Drive answers 500, at most `tries` calls in all. The test stack of Drive sometimes fails under load. */
export async function retryOn500(send: () => Promise<Response>, { tries = RETRY_TRIES, pauseMs = RETRY_PAUSE_MS }: { tries?: number; pauseMs?: number } = {}): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await send();
    if (response.status !== 500 || attempt >= tries) return response;
    await new Promise((done) => setTimeout(done, pauseMs));
  }
}

// A read, a delete, and a rename give the same result when they run twice. The login and the two upload calls are the setup of a test.
const REPEATABLE = new Set(["GET", "DELETE", "PATCH"]);
const SETUP_PATHS = new Set(["/api/v1.0/e2e/user-auth/", "/api/v1.0/items/"]);
const isSetupCall = (method: string, path: string): boolean => method === "POST" && (SETUP_PATHS.has(path) || /^\/api\/v1\.0\/items\/[^/]+\/upload-ended\/$/.test(path));

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

let counter = 0;
/** A name that no other test or run uses. */
export function uniqueName(prefix: string, ext = "md"): string {
  counter++;
  return `${prefix}-${process.pid}-${Date.now().toString(36)}-${counter}.${ext}`;
}

export const uniqueEmail = (prefix: string): string => `${uniqueName(prefix, "test").replace(/\.test$/, "")}@example.com`;

/** One logged-in Drive user with its own cookies. */
export class DriveUser {
  private cookies = new Map<string, string>();
  email = "";
  id = "";

  private cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private async api(method: string, path: string, body?: unknown): Promise<unknown> {
    const csrf = this.cookies.get("csrftoken");
    const headers: Record<string, string> = { Cookie: this.cookieHeader(), Referer: DRIVE_URL };
    if (csrf) headers["X-CSRFToken"] = csrf;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const send = () => fetch(`${DRIVE_URL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const response = REPEATABLE.has(method) || isSetupCall(method, path) ? await retryOn500(send) : await send();
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const text = await response.text();
    if (!response.ok) throw new HttpError(`${method} ${path} -> ${response.status}: ${text}`, response.status);
    return text ? JSON.parse(text) : null;
  }

  static async login(prefix: string): Promise<DriveUser> {
    const user = new DriveUser();
    user.email = uniqueEmail(prefix);
    user.cookies.set("csrftoken", randomToken());
    await user.api("POST", "/api/v1.0/e2e/user-auth/", { email: user.email });
    const me = (await user.api("GET", "/api/v1.0/users/me/")) as { id: string };
    user.id = me.id;
    return user;
  }

  /** Cookies for a browser context of this user. */
  browserCookies(): { name: string; value: string; url: string }[] {
    return [...this.cookies].map(([name, value]) => ({ name, value, url: DRIVE_URL }));
  }

  /** Creates a file item, stores the bytes through the presigned PUT, and ends the upload. */
  async upload(filename: string, bytes: Uint8Array | string): Promise<DriveItem> {
    const body = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
    const item = (await this.api("POST", "/api/v1.0/items/", { type: "file", filename, size: body.length })) as { id: string; policy: string };
    const put = await fetch(item.policy, { method: "PUT", headers: { "x-amz-acl": "private" }, body });
    if (!put.ok) throw new HttpError(`PUT policy -> ${put.status}: ${await put.text()}`, put.status);
    await this.api("POST", `/api/v1.0/items/${item.id}/upload-ended/`, {});
    return { id: item.id, filename };
  }

  async share(item: DriveItem, user: DriveUser, role: "reader" | "editor"): Promise<void> {
    await this.api("POST", `/api/v1.0/items/${item.id}/accesses/`, { user_id: user.id, role });
  }

  async detail(item: DriveItem): Promise<ItemDetail> {
    const d = (await this.api("GET", `/api/v1.0/items/${item.id}/`)) as Record<string, unknown>;
    return {
      id: String(d.id),
      title: String(d.title),
      filename: String(d.filename),
      size: (d.size as number | null) ?? null,
      updatedAt: String(d.updated_at),
      uploadState: String(d.upload_state),
      deletedAt: (d.deleted_at as string | null) ?? null,
      mimetype: (d.mimetype as string | null | undefined) ?? null,
    };
  }

  /** The WOPI launch data of the item. Each call gives a new access token. */
  async wopiLaunch(item: DriveItem): Promise<WopiLaunch> {
    const d = (await this.api("GET", `/api/v1.0/items/${item.id}/wopi/`)) as {
      launch_url: string;
      access_token: string;
      access_token_ttl: number;
    };
    return { launchUrl: d.launch_url, accessToken: d.access_token, accessTokenTtl: d.access_token_ttl };
  }

  /** The Drive interface renames an item with a PATCH of the title. */
  async rename(item: DriveItem, title: string): Promise<void> {
    await this.api("PATCH", `/api/v1.0/items/${item.id}/`, { title });
  }

  /** Drive moves the item to the trash (soft delete). */
  async trash(item: DriveItem): Promise<void> {
    await this.api("DELETE", `/api/v1.0/items/${item.id}/`);
  }
}

/** The stored bytes of the item, read from the object storage with the key that Drive uses. */
export async function storedBytes(item: DriveItem, filename = item.filename): Promise<Buffer> {
  const response = await fetch(presign("GET", `item/${item.id}/${filename}`));
  if (!response.ok) throw new HttpError(`GET stored bytes -> ${response.status}`, response.status);
  return Buffer.from(await response.arrayBuffer());
}

export async function storedText(item: DriveItem, filename = item.filename): Promise<string> {
  return (await storedBytes(item, filename)).toString("utf8");
}

/** Replaces the stored bytes behind Drive, like a second upload that Drive does not see. */
export async function replaceStoredBytes(item: DriveItem, bytes: string): Promise<void> {
  const response = await fetch(presign("PUT", `item/${item.id}/${item.filename}`), { method: "PUT", body: bytes });
  if (!response.ok) throw new HttpError(`PUT stored bytes -> ${response.status}`, response.status);
}

/** The string of a pickled `str`: the Python cache of Drive stores each value with pickle protocol 4 or 5. */
function unpickleString(raw: Buffer): string {
  // Offsets: 2 bytes of protocol, 9 bytes of frame header, then SHORT_BINUNICODE (0x8c) and a one-byte length.
  if (raw[0] === 0x80 && raw[11] === 0x8c) return raw.subarray(13, 13 + raw[12]!).toString("utf8");
  if (raw[0] === 0x80 && raw[11] === 0x58) return raw.subarray(16, 16 + raw.readUInt32LE(12)).toString("utf8");
  throw new Error(`the lock value is not a pickled string: ${raw.toString("hex")}`);
}

/**
 * The WOPI lock value that Drive holds for the item, or an empty string.
 * It reads the key in Redis: `manage.py shell` needed up to 35 s under load. The key is `drive:1:wopi_lock:<item id>`
 * (key prefix `drive`, key version 1, `LockService._lock_key` of Drive).
 */
export async function wopiLock(item: DriveItem): Promise<string> {
  const { stdout } = await run("docker", ["compose", "-f", COMPOSE_FILE, "exec", "-T", "redis", "redis-cli", "GET", `drive:1:wopi_lock:${item.id}`], {
    env: { ...process.env, DOCKER_USER: "0:0" },
    encoding: "buffer",
  });
  const raw = stdout.subarray(0, stdout.length - (stdout[stdout.length - 1] === 0x0a ? 1 : 0));
  return raw.length === 0 ? "" : unpickleString(raw);
}
