/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按工作台连接隔离浏览器上下文，登录换号，注销或断线取消原上下文的交付。
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { CLI_IDLE_MS } from "@narrative-maestro/shared";
import type { WebChannel } from "./web-channel.ts";

interface Entry {
  readonly lifetime: AbortController;
  readonly csrf: string;
  readonly session?: string;
  readonly expiry: NodeJS.Timeout;
}
interface Reference {
  readonly reference: string;
  readonly csrf: string;
}
interface AuthorSession {
  readonly session: string;
  readonly csrf: string;
  readonly signal: AbortSignal;
}

// 容器与过期回调只保留摘要。拒绝非规范的引用，不能让宽松解码产生等价凭据。
function lookupKey(reference: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(reference)) return "";
  return createHash("sha256").update(reference, "ascii").digest("hex");
}

function matches(expected: string | undefined, supplied: string): boolean {
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

// 每条连接独占容器。引用只交 Worker，Cookie 只交写作机内部适配器。
export class WebContexts {
  readonly #channel: WebChannel;
  readonly #entries = new Map<string, Entry>();
  #pending = 0;
  constructor(channel: WebChannel) {
    this.#channel = channel;
    channel.signal.throwIfAborted();
    channel.signal.addEventListener(
      "abort",
      () => {
        for (const key of this.#entries.keys()) this.#forget(key);
      },
      { once: true }
    );
  }
  #forget(key: string): void {
    const row = this.#entries.get(key);
    if (!row) return;
    this.#entries.delete(key);
    clearTimeout(row.expiry);
    row.lifetime.abort();
  }
  #create(csrf: string, session?: string): Reference | undefined {
    if (this.#channel.signal.aborted || !csrf || this.#entries.size + this.#pending >= 32) return;
    const reference = randomBytes(32).toString("base64url");
    const key = lookupKey(reference);
    if (!key || this.#entries.has(key)) return;
    const expiry = setTimeout(() => {
      this.#forget(key);
    }, CLI_IDLE_MS).unref();
    this.#entries.set(key, {
      csrf,
      ...(session ? { session } : {}),
      lifetime: new AbortController(),
      expiry
    });
    return { reference, csrf };
  }
  start(origin: string, csrf: string): Reference | undefined {
    if (origin !== this.#channel.origin) return;
    return this.#create(csrf);
  }
  // 仅在上游核实作者身份及空间后换号。核实前即销毁匿名引用，拒绝并发重复登录。
  async login(
    origin: string,
    reference: string,
    csrf: string,
    authenticate: (
      signal: AbortSignal
    ) => Promise<{ session: string; csrf: string; account: string; tenant: string } | undefined>
  ): Promise<Reference | undefined> {
    const key = lookupKey(reference);
    const row = this.#entries.get(key);
    if (origin !== this.#channel.origin || !row || row.session || !matches(row.csrf, csrf)) return;
    this.#forget(key);
    this.#pending++;
    let logged;
    try {
      logged = await authenticate(this.#channel.signal);
      if (
        !logged?.session ||
        logged.csrf === csrf ||
        !(await this.#channel.accepts(logged.account, logged.tenant))
      )
        return;
    } finally {
      this.#pending--;
    }
    return this.#create(logged.csrf, logged.session);
  }
  read(origin: string, reference: string): AuthorSession | undefined {
    const row = this.#entries.get(lookupKey(reference));
    if (origin !== this.#channel.origin || !row?.session || this.#channel.signal.aborted) return;
    row.expiry.refresh();
    return { session: row.session, csrf: row.csrf, signal: row.lifetime.signal };
  }
  write(origin: string, reference: string, csrf: string): AuthorSession | undefined {
    if (!matches(this.#entries.get(lookupKey(reference))?.csrf, csrf)) return;
    return this.read(origin, reference);
  }
  logout(origin: string, reference: string, csrf: string): boolean {
    if (!this.write(origin, reference, csrf)) return false;
    this.#forget(lookupKey(reference));
    return true;
  }
}
