import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scrypt,
} from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";

export interface Mapping {
  directoryId: string;
  alias: string;
}
export interface SyncConfig {
  url: string;
  token: string;
  passphrase: string;
  automatic: boolean;
  projects: Mapping[];
}

export function validate(config: SyncConfig) {
  if (typeof config.url !== "string") throw Error("Invalid server URL");
  const u = new URL(config.url);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== "/" ||
    !(
      u.protocol === "https:" ||
      (u.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname))
    )
  )
    throw Error("HTTPS or loopback required");
  if (
    typeof config.token !== "string" ||
    !/^[\w-]{43}$/.test(config.token) ||
    typeof config.passphrase !== "string" ||
    config.passphrase.length < 16 ||
    config.passphrase.length > 1024
  )
    throw Error("Invalid device token or passphrase (16+ characters)");
  if (
    typeof config.automatic !== "boolean" ||
    !Array.isArray(config.projects) ||
    !config.projects.length
  )
    throw Error("Select a project");
  const projects = config.projects.map(({ directoryId, alias }) => {
    if (
      typeof directoryId !== "string" ||
      !directoryId ||
      typeof alias !== "string" ||
      !alias.trim() ||
      alias.length > 100
    )
      throw Error("Missing directory or project alias");
    return { directoryId, alias: alias.trim().normalize("NFC") };
  });
  if (
    new Set(projects.map((p) => p.alias)).size < projects.length ||
    new Set(projects.map((p) => p.directoryId)).size < projects.length
  )
    throw Error("Duplicate project or alias");
  return {
    url: u.origin,
    token: config.token,
    passphrase: config.passphrase,
    projects,
    automatic: config.automatic,
  };
}

export class SyncHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Snow Sync HTTP " + status);
    this.status = status;
  }
}

const hex = /^[a-f0-9]{64}$/;
const rawLimit = 64 * 1024 * 1024;
const wireLimit = 16 * 1024 * 1024;
export async function connect(input: SyncConfig) {
  const config = validate(input);
  const headers: Record<string, string> = {
    Authorization: "Bearer " + config.token,
  };
  async function request(path: string, put?: { body?: Buffer; tag?: string }) {
    const signal = AbortSignal.timeout(30000);
    const init: RequestInit = {
      method: put ? "PUT" : "GET",
      redirect: "error",
      signal,
      headers: { ...headers, ...(put?.tag ? { "X-Snow-Tag": put.tag } : {}) },
      body: put?.body ? new Uint8Array(put.body) : undefined,
    };
    try {
      return await transfer(path, init);
    } catch (error) {
      const code =
        error instanceof TypeError
          ? (error.cause as NodeJS.ErrnoException | undefined)?.code
          : undefined;
      if (
        signal.aborted ||
        (code !== "ECONNRESET" && code !== "EPIPE" && code !== "UND_ERR_SOCKET")
      )
        throw error;
      // GET and PUT are idempotent. Replay the original bytes and tag once
      // within the same deadline, even if the relay already committed the PUT.
      return transfer(path, init);
    }
  }
  async function transfer(path: string, init: RequestInit) {
    const response = await fetch(config.url + "/v1/" + path, init);
    if (!response.ok) {
      await response.body?.cancel();
      throw new SyncHttpError(response.status);
    }
    const parts: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > wireLimit) {
          await reader.cancel();
          throw Error("Response too large");
        }
        parts.push(value);
      }
    }
    return {
      body: Buffer.concat(parts),
      tag: response.headers.get("x-snow-tag"),
    };
  }
  const { salt } = JSON.parse((await request("vault")).body.toString());
  if (typeof salt !== "string" || !hex.test(salt)) throw Error("Invalid vault");
  // Keep the event loop responsive to idle socket closes during key derivation.
  const master = await new Promise<Buffer>((resolve, reject) => {
    scrypt(
      config.passphrase,
      Buffer.from(salt, "hex"),
      32,
      { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
  const mac = (label: string) =>
    createHmac("sha256", master)
      .update("snow-sync-v1:" + label)
      .digest("hex");
  headers["X-Snow-Proof"] = mac("vault");
  await request("vault", {});
  const key = Buffer.from(mac("encryption"), "hex");
  return {
    project: (alias: string) => mac("project:" + alias),
    async heads(project: string) {
      const rows = JSON.parse((await request(project)).body.toString());
      const heads = new Map<string, number>();
      for (const { thread, rev } of rows) {
        if (
          typeof thread !== "string" ||
          !hex.test(thread) ||
          !Number.isSafeInteger(rev) ||
          rev < 1 ||
          rev > 999999999 ||
          heads.has(thread)
        )
          throw Error("Invalid manifest");
        heads.set(thread, rev);
      }
      return heads;
    },
    async push(path: string, json: string) {
      if (Buffer.byteLength(json) > rawLimit) throw Error("Event too large");
      const tag = mac("event:" + path + ":" + json);
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(path + ":" + tag));
      const payload = Buffer.concat([
        nonce,
        cipher.update(gzipSync(json)),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      if (payload.length > wireLimit) throw Error("Event too large");
      await request(path, { body: payload, tag });
    },
    async pull(path: string) {
      const { body, tag } = await request(path);
      if (!tag || !hex.test(tag) || body.length < 29)
        throw Error("Invalid event");
      const cipher = createDecipheriv("aes-256-gcm", key, body.subarray(0, 12));
      cipher.setAAD(Buffer.from(path + ":" + tag));
      cipher.setAuthTag(body.subarray(-16));
      const plain = Buffer.concat([
        cipher.update(body.subarray(12, -16)),
        cipher.final(),
      ]);
      return JSON.parse(
        gunzipSync(plain, { maxOutputLength: rawLimit }).toString(),
      );
    },
  };
}
