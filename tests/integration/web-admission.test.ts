/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实通道、认证服务与工作稿路由之间停住单个只读查询，核对准入、换号及最后投递。
 */
import { EventEmitter, getEventListeners, once } from "node:events";
import { setImmediate as turn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createAuthService, type SessionInsert, type SystemDb } from "@narrative-maestro/core";
import {
  CLI_REQUEST_MS,
  WEB_CSRF,
  WEB_LOGIN,
  WEB_LOGOUT,
  WEB_ME,
  WEB_REF,
  WEB_STREAMS,
  createUuidV7
} from "@narrative-maestro/shared";
import { createApp } from "../../apps/api/src/app.ts";
import { authorRoute } from "../../apps/api/src/cli/web-adapter.ts";
import { openWebChannel } from "../../apps/api/src/cli/web-channel.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import {
  createUnexpectedChapterService,
  createUnexpectedMaterialService
} from "../helpers/chapter-service.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";

const config = loadAppConfig({ NODE_ENV: "test" });
const draft = "/api/v1/chapters/" + createUuidV7() + "/draft";
const start = Date.UTC(2026, 0, 1);
const ttl = 60000;
const stamp = new Date(start);
const user = {
  id: createUuidV7(),
  name: "测试",
  email: "test@test.local",
  emailVerified: null,
  image: null,
  timezone: "UTC",
  createdAt: stamp,
  updatedAt: stamp
};
const tenant = {
  id: createUuidV7(),
  ownerUserId: user.id,
  plan: "free" as const,
  name: "测试空间",
  createdAt: stamp
};
const owner = {
  account: user.id,
  tenant: tenant.id,
  instance: "test",
  device: "test",
  fingerprint: "test",
  generation: "one"
};
const reject = (): Promise<never> => Promise.reject(Error("不应调用"));
const csrfSchema = z.object({ data: z.object({ csrf_token: z.string() }) });

async function fixture() {
  const control = {
    time: start,
    holds: 0,
    released: 0,
    saves: 0,
    checks: 0,
    checksAtWrite: 0,
    verifications: 0,
    logins: 0,
    debits: 0,
    delayLimit: false,
    failLimit: false,
    delayCreate: false,
    delaySave: false,
    reads: 0,
    exits: 0,
    holdLogin: false,
    delayBody: false,
    expireOnHeaders: false,
    failLate: false,
    removed: false,
    stallDevice: false,
    holdAfterLookup: false,
    ending: false,
    holdBeforeEnd: false
  };
  const sessions = new Map<string, SessionInsert>();
  const gate = new EventEmitter();
  gate.setMaxListeners(2 * WEB_STREAMS);
  let blocked: AbortSignal | undefined;
  const db: SystemDb = {
    get cliIdentity(): never {
      throw Error("无需登记");
    },
    get autoReviewScan(): never {
      throw Error("无需审核");
    },
    tenants: { findOwnerTenantByUser: reject, insertTenantWithOwner: reject },
    auth: {
      findUserByEmail: reject,
      upsertUserByEmail: reject,
      verifyWebAuthor() {
        control.verifications++;
        return Promise.resolve(user.id);
      },
      async createSession(row) {
        if (control.delayCreate) await once(gate, "release");
        control.logins++;
        sessions.set(row.sessionToken, row);
        control.stallDevice = control.holdLogin;
      },
      deleteSession(key) {
        if (sessions.delete(key)) control.exits++;
        return Promise.resolve();
      },
      async findSessionUserWithOwnerTenant(key, now) {
        control.checks++;
        const row = sessions.get(key);
        if (!row || row.expires <= now) return null;
        if (control.holds > 0) {
          control.holds--;
          await once(gate, "release");
          control.released++;
          if (control.failLate) throw Error("迟到查询失败");
        }
        if (control.holdAfterLookup || (control.holdBeforeEnd && control.ending)) control.stallDevice = true;
        return { user, tenant, expires: row.expires };
      }
    }
  };
  const authService = createAuthService({
    sessionTtlMs: ttl,
    now: () => new Date(control.time),
    withSystemTransaction: (fn) => fn(db)
  });
  const app = createApp({
    config,
    authService,
    valkeyClient: {
      async eval() {
        control.debits++;
        if (control.delayLimit) {
          if (control.failLimit && control.debits % 2 === 1) throw Error("首项限流失败");
          await once(gate, "release");
          if (control.failLimit) throw Error("迟到限流错误");
        }
        return [1, 0];
      }
    },
    projectService: {
      createProject: reject,
      listProjects: reject,
      getProject: reject,
      patchProject: reject,
      deleteProject: reject
    },
    materialService: {
      ...createUnexpectedMaterialService(),
      adoptDraft(_ctx, _request, cmd) {
        control.saves++;
        control.checksAtWrite = control.checks;
        return Promise.resolve({
          replayed: false as const,
          result: {
            adoptionId: createUuidV7(),
            beforeVersionId: createUuidV7(),
            draft: {
              chapterId: cmd.chapterId,
              draftRevision: 2,
              draftUpdatedAt: stamp,
              draftBaseChapterRevision: 1,
              draftBaseGitRef: null
            }
          }
        });
      }
    },
    chapterService: {
      ...createUnexpectedChapterService(),
      async saveDraft(_ctx, cmd) {
        control.saves++;
        control.checksAtWrite = control.checks;
        if (control.delaySave) await once(gate, "release");
        return {
          chapterId: cmd.chapterId,
          draftRevision: 2,
          draftUpdatedAt: stamp,
          draftBaseChapterRevision: 1,
          draftBaseGitRef: null
        };
      },
      getDraft(_ctx, id) {
        control.reads++;
        return Promise.resolve({
          id,
          draftRevision: 1,
          draftUpdatedAt: stamp,
          draftContentTemp: "合成",
          draftSessionId: createUuidV7(),
          draftBaseChapterRevision: 1,
          draftBaseGitRef: null
        });
      }
    },
    ruleService: { createRule: reject, listRules: reject, patchRule: reject },
    outlineService: createUnexpectedOutlineService(),
    directorService: {
      getWriting: reject,
      listMessages: reject,
      createMessage: reject,
      advanceStage: reject,
      close: () => Promise.resolve()
    },
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: { startGeneration: reject, close: () => Promise.resolve() },
    reviewerService: createUnexpectedReviewerService()
  });
  const link = new AbortController();
  const channel = await openWebChannel(
    { operation_id: createUuidV7(), origin_id: "a".repeat(32), local_port: 33221 },
    link.signal,
    async (signal) => {
      if (control.stallDevice) {
        control.stallDevice = false;
        blocked = signal;
        await once(gate, "release");
        control.released++;
      }
      return control.removed ? undefined : owner;
    },
    (["GET", "POST", "PATCH"] as const).map((m) =>
      authorRoute(
        m,
        (req) => {
          // 只停住 Hono 读取请求体的第一步。真实 body-limit 随后仍会替换 Request。
          if (control.delayBody && req.method === "PATCH" && req.body) {
            const body = req.body;
            const reader = body.getReader();
            const read = reader.read.bind(reader);
            vi.spyOn(reader, "read").mockImplementationOnce(async () => {
              await once(gate, "release");
              return read();
            });
            vi.spyOn(body, "getReader").mockReturnValueOnce(reader);
          }
          return app.fetch(req);
        },
        config.session
      )
    )
  );
  const events: string[] = [];
  function browser() {
    let ref = "",
      csrf = "";
    async function call(path: string, method = "GET", body = "", signal = link.signal) {
      let data = "",
        status = 0;
      await channel.deliver(
        channel.reply.channel_id,
        method,
        path,
        signal,
        (part) => {
          events.push("body");
          data += Buffer.from(part).toString();
          return Promise.resolve();
        },
        {
          trace: createUuidV7(),
          input: {
            channel,
            path,
            method,
            headers: {
              [WEB_REF]: ref,
              "x-csrf-token": csrf,
              ...(path.endsWith("/adoptions") && {
                "idempotency-key": "chapter.draft.adopt:" + createUuidV7()
              })
            },
            body: Buffer.from(body)
          },
          respond(s, h) {
            events.push("headers");
            if (control.expireOnHeaders) control.time = start + ttl;
            status = s;
            if (h[WEB_REF]) ref = h[WEB_REF];
          }
        },
        {
          wait: () => {
            control.ending = true;
            return Promise.resolve();
          },
          complete: () => {
            events.push("end");
          }
        }
      );
      if (path === WEB_CSRF) csrf = csrfSchema.parse(JSON.parse(data)).data.csrf_token;
      return status;
    }
    return {
      init: () => call(WEB_CSRF),
      login: (s?: AbortSignal) =>
        call(WEB_LOGIN, "POST", JSON.stringify({ email: user.email, password: createUuidV7() }), s),
      logout: () => call(WEB_LOGOUT, "POST"),
      me: () => call(WEB_ME),
      read: () => call(draft),
      adopt: (s?: AbortSignal) =>
        call(
          draft + "/adoptions",
          "POST",
          JSON.stringify({
            writing_id: createUuidV7(),
            chapter_revision: 1,
            draft_revision: 1,
            base_git_ref: null,
            draft_session_id: createUuidV7(),
            base_sha256: "0".repeat(64),
            action: "insert",
            source: { start: 0, end: 1 },
            target: { start: 0, end: 0 }
          }),
          s
        ),
      save: (s?: AbortSignal) =>
        call(
          draft,
          "PATCH",
          JSON.stringify({
            client_updated_at: stamp.toISOString(),
            draft_content_temp: "合成",
            chapter_revision: 1,
            base_git_ref: null,
            draft_revision: 1,
            draft_session_id: createUuidV7()
          }),
          s
        )
    };
  }
  const page = browser();
  async function signIn(b: ReturnType<typeof browser>) {
    expect(await b.init()).toBe(200);
    expect(await b.login()).toBe(200);
    expect(await b.init()).toBe(200);
  }
  try {
    await signIn(page);
  } catch (e) {
    channel.close();
    throw e;
  }
  events.length = 0;
  control.ending = false;
  return {
    control,
    page,
    events,
    browser,
    signIn,
    gate,
    channel,
    revoke: () => {
      sessions.clear();
    },
    blocked: () => blocked,
    release: () => {
      gate.emit("release");
    }
  };
}

const outcome = (task: Promise<number>) => task.catch(() => "cancelled" as const);
async function sample(task: Promise<number | "cancelled">) {
  await turn();
  return Promise.race([task, Promise.resolve("pending")]);
}

it.each(["成功", "拒绝"])("八条首次准入取消后第九条可写，旧查询迟到%s不进工作稿处理器", async (mode) => {
  const { control, page, channel, gate, events, release } = await fixture();
  const cancel = Array.from({ length: WEB_STREAMS }, () => new AbortController());
  control.holds = WEB_STREAMS;
  control.failLate = mode === "拒绝";
  const pending = Promise.all(cancel.map((c) => outcome(page.save(c.signal))));
  try {
    await turn();
    expect(gate.listenerCount("release")).toBe(WEB_STREAMS);
    cancel.forEach((c) => {
      c.abort();
    });
    await turn();
    const early = await Promise.race([pending, Promise.resolve("pending")]);
    const ninth = await outcome(page.save());
    release();
    await pending;
    await turn();
    expect({ early, ninth, saves: control.saves, released: control.released, events }).toEqual({
      early: Array.from({ length: WEB_STREAMS }, () => "cancelled"),
      ninth: 200,
      saves: 1,
      released: WEB_STREAMS,
      events: ["headers", "body", "end"]
    });
  } finally {
    channel.close();
    release();
    await pending;
  }
});

it.each(["注销", "超时", "断链"])(
  "首次登录查询挂起时%s立即结束，迟到快照不能写入且不牵连独立登录",
  async (mode) => {
    const { control, page, channel, gate, events, release, browser, signIn } = await fixture();
    const other = browser();
    try {
      await signIn(other);
      events.length = 0;
      control.holds = 1;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const task = outcome(page.save());
      try {
        await turn();
        expect(gate.listenerCount("release")).toBe(1);
        if (mode === "注销") expect(await page.logout()).toBe(200);
        else if (mode === "断链") channel.close();
        else await vi.advanceTimersByTimeAsync(CLI_REQUEST_MS);
        const early = await sample(task);
        const released = control.released;
        release();
        await task;
        await turn();
        expect([early, released, control.released, control.saves, control.exits, events]).toEqual([
          "cancelled",
          0,
          1,
          0,
          mode === "注销" ? 1 : 0,
          mode === "注销" ? ["headers", "body", "end"] : []
        ]);
        if (mode !== "断链") expect(await other.save()).toBe(200);
      } finally {
        release();
        await task;
        vi.useRealTimers();
      }
    } finally {
      channel.close();
    }
  }
);

it("换号核验只取消当前流即释放等待，迟到归属不补发引用且另一登录可用", async () => {
  const { control, page, channel, events, browser, blocked, release } = await fixture();
  const other = browser(),
    ctl = new AbortController();
  try {
    expect(await other.init()).toBe(200);
    events.length = 0;
    control.holdLogin = true;
    const task = outcome(other.login(ctl.signal));
    try {
      await turn();
      const signal = blocked();
      if (!signal) throw Error("没有进入换号核验");
      ctl.abort();
      const early = await sample(task);
      expect([
        early,
        signal.aborted,
        channel.signal.aborted,
        control.released,
        getEventListeners(signal, "abort").length
      ]).toEqual(["cancelled", true, false, 0, 0]);
    } finally {
      release();
      await task;
      await turn();
    }
    expect([events, control.released]).toEqual([[], 1]);
    expect(await page.me()).toBe(200);
    expect(await other.me()).toBe(401);
  } finally {
    release();
    channel.close();
  }
});

it.each(["设备移除", "到期", "取消"])("登录通过后最后一次准入复核期间%s禁止派发", async (mode) => {
  const { control, page, channel, gate, release, events } = await fixture();
  const ctl = new AbortController();
  control.holdAfterLookup = true;
  const task = outcome(page.save(ctl.signal));
  try {
    await turn();
    expect(gate.listenerCount("release")).toBe(1);
    control.holdAfterLookup = false;
    if (mode === "设备移除") control.removed = true;
    else if (mode === "到期") control.time = start + ttl;
    else ctl.abort();
    release();
    expect(await task).toBe(mode === "到期" ? 401 : "cancelled");
    expect(control.saves).toBe(0);
    expect(events).toEqual(mode === "到期" ? ["headers", "body", "end"] : []);
  } finally {
    channel.close();
    release();
    await task;
  }
});

it.each([-1, 0, 1])("末次设备复核跨登录截止点 %i 毫秒时按原期限裁决完成回执", async (delta) => {
  const { control, page, channel, gate, events, release } = await fixture();
  control.holdBeforeEnd = true;
  const task = outcome(page.read());
  try {
    await turn();
    expect([gate.listenerCount("release"), events, control.reads]).toEqual([1, ["headers", "body"], 1]);
    control.holdBeforeEnd = false;
    control.time = start + ttl + delta;
    release();
    expect(await task).toBe(delta < 0 ? 200 : "cancelled");
    expect(events).toEqual(delta < 0 ? ["headers", "body", "end"] : ["headers", "body"]);
    expect(await page.me()).toBe(delta < 0 ? 200 : 401);
    expect([control.exits, control.reads]).toEqual([0, 1]);
  } finally {
    channel.close();
    release();
    await task;
  }
});

it.each(["取消", "到期"])("Hono 读取请求体时%s，替换 Request 后仍按原准入阻止保存", async (mode) => {
  const { control, page, channel, gate, release } = await fixture();
  control.delayBody = true;
  const ctl = new AbortController();
  const task = outcome(page.save(ctl.signal));
  try {
    await turn();
    expect(gate.listenerCount("release")).toBe(1);
    if (mode === "取消") ctl.abort();
    else control.time = start + ttl;
    release();
    expect([await task, control.saves, control.exits]).toEqual([mode === "取消" ? "cancelled" : 401, 0, 0]);
  } finally {
    release();
    channel.close();
    await task;
  }
});

it("首次查库取得有效快照但返回时已到期，只返回未登录且不撤权", async () => {
  const { control, page, channel, gate, release } = await fixture();
  control.holds = 1;
  const task = outcome(page.save());
  try {
    await turn();
    expect(gate.listenerCount("release")).toBe(1);
    control.time = start + ttl;
    release();
    expect([await task, control.saves, control.exits]).toEqual([401, 0, 0]);
  } finally {
    release();
    channel.close();
    await task;
  }
});

it("同步发送响应头跨登录截止点后不再写出正文或尾部", async () => {
  const { control, page, channel, events } = await fixture();
  control.expireOnHeaders = true;
  try {
    expect(await outcome(page.read())).toBe("cancelled");
    expect([events, control.reads, control.exits]).toEqual([["headers"], 1, 0]);
  } finally {
    channel.close();
  }
});

// Hono 限流器先读取原请求，parseJsonBody 再从替换后的请求取文本或严格解码的字节。
function holdParse(gate: EventEmitter, stage: string) {
  if (stage === "限流读取") return;
  if (stage === "严格字节解码") {
    return vi.spyOn(Request.prototype, "arrayBuffer").mockImplementationOnce(async function (this: Request) {
      await once(gate, "release");
      return this.arrayBuffer();
    });
  }
  return vi.spyOn(Request.prototype, "text").mockImplementationOnce(async function (this: Request) {
    await once(gate, "release");
    return this.text();
  });
}

for (const stage of ["限流读取", "JSON 解码", "严格字节解码"]) {
  it.each(["正常", "设备移除", "异端撤销", "取消", "注销", "到期"])(
    "工作台" + stage + "期间%s只允许原登录与设备仍有效时写入一次",
    async (mode) => {
      const { control, page, channel, gate, release, revoke } = await fixture();
      control.delayBody = stage === "限流读取";
      const spy = holdParse(gate, stage);
      const ctl = new AbortController();
      const adoption = stage === "严格字节解码";
      const task = outcome(adoption ? page.adopt(ctl.signal) : page.save(ctl.signal));
      try {
        await turn();
        expect([gate.listenerCount("release"), control.saves, control.checks]).toEqual([1, 0, 1]);
        if (mode === "设备移除") control.removed = true;
        if (mode === "异端撤销") revoke();
        if (mode === "取消") ctl.abort();
        if (mode === "注销") expect(await page.logout()).toBe(200);
        if (mode === "到期") control.time = start + ttl;
        release();
        const status = await task;
        const expected = mode === "异端撤销" || mode === "到期" ? 401 : "cancelled";
        expect([status, control.saves, control.exits, channel.signal.aborted]).toEqual([
          mode === "正常" ? (adoption ? 201 : 200) : expected,
          mode === "正常" ? 1 : 0,
          mode === "注销" ? 1 : 0,
          mode === "设备移除"
        ]);
        if (mode === "正常") expect(control.checksAtWrite).toBe(2);
      } finally {
        release();
        channel.close();
        await task;
        spy?.mockRestore();
      }
    }
  );
}

for (const stage of ["限流", "严格字节解码"]) {
  it.each(["正常", "取消", "断链", "超时", "设备移除"])(
    "工作台登录" + stage + "期间%s，未通过复核不验证作者或建会话",
    async (mode) => {
      const { control, page, channel, gate, browser, release } = await fixture();
      const other = browser();
      const ctl = new AbortController();
      try {
        expect(await other.init()).toBe(200);
        control.delayLimit = stage === "限流";
        const spy = control.delayLimit ? undefined : holdParse(gate, stage);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const work = outcome(other.login(ctl.signal));
        try {
          await turn();
          expect(gate.listenerCount("release")).toBe(control.delayLimit ? 2 : 1);
          if (mode === "设备移除") control.removed = true;
          if (mode === "取消") ctl.abort();
          if (mode === "断链") channel.close();
          if (mode === "超时") await vi.advanceTimersByTimeAsync(CLI_REQUEST_MS);
          const early = await sample(work);
          release();
          const result = await work;
          await turn();
          const count = mode === "正常" ? 2 : 1;
          expect([result, control.debits, control.verifications, control.logins]).toEqual([
            mode === "正常" ? 200 : "cancelled",
            4,
            count,
            count
          ]);
          if (mode !== "正常" && mode !== "设备移除") expect(early).toBe("cancelled");
          if (!channel.signal.aborted) expect(await page.me()).toBe(200);
        } finally {
          release();
          await work;
          vi.useRealTimers();
          spy?.mockRestore();
        }
      } finally {
        channel.close();
      }
    }
  );
}

it("登录两项限流一早一晚失败，取消仍受核验上限约束且实际收尾后恢复", async () => {
  const { control, channel, gate, browser, release, page } = await fixture();
  const other = browser();
  const cap = 2 * WEB_STREAMS;
  const tasks = [];
  try {
    control.delayLimit = true;
    control.failLimit = true;
    for (let i = 0; i < cap; i++) {
      expect(await other.init()).toBe(200);
      const ctl = new AbortController();
      const work = outcome(other.login(ctl.signal));
      tasks.push(work);
      await turn();
      ctl.abort();
      expect(await sample(work)).toBe("cancelled");
    }
    expect(await other.init()).toBe(200);
    const excess = outcome(other.login());
    tasks.push(excess);
    const result = await sample(excess);
    expect(result).toBe(500);
    expect([gate.listenerCount("release"), control.debits, control.verifications, control.logins]).toEqual([
      cap,
      2 + cap * 2,
      1,
      1
    ]);
    release();
    await turn();
    control.delayLimit = false;
    expect(await other.init()).toBe(200);
    expect([await other.login(), await page.me(), control.verifications, control.logins]).toEqual([
      200, 200, 2, 2
    ]);
  } finally {
    channel.close();
    release();
    await Promise.all(tasks);
  }
});

it("八条保存已解析后在复核中取消，迟到查询失败不阻止另一条合法保存", async () => {
  const { control, channel, gate, page, release, events } = await fixture();
  const cancel = Array.from({ length: WEB_STREAMS }, () => new AbortController());
  control.delayBody = true;
  const work = Promise.all(cancel.map((c) => outcome(page.save(c.signal))));
  try {
    await turn();
    expect([gate.listenerCount("release"), control.checks]).toEqual([WEB_STREAMS, WEB_STREAMS]);
    control.delayBody = false;
    control.holds = WEB_STREAMS;
    control.failLate = true;
    release();
    await turn();
    expect([gate.listenerCount("release"), control.checks, control.saves]).toEqual([
      WEB_STREAMS,
      2 * WEB_STREAMS,
      0
    ]);
    cancel.forEach((c) => {
      c.abort();
    });
    await turn();
    const early = await Promise.race([work, Promise.resolve("pending")]);
    const next = await outcome(page.save());
    expect([early, next, control.saves, control.released, events]).toEqual([
      Array.from({ length: WEB_STREAMS }, () => "cancelled"),
      200,
      1,
      0,
      ["headers", "body", "end"]
    ]);
    release();
    await turn();
    expect([control.released, control.saves]).toEqual([WEB_STREAMS, 1]);
  } finally {
    channel.close();
    release();
    await work;
  }
});

it.each(["到期", "注销", "设备移除", "取消"])(
  "JSON 解析完成后的设备复核期间%s仍禁止派发保存",
  async (mode) => {
    const { control, channel, gate, page, release } = await fixture();
    const spy = holdParse(gate, "JSON 解码");
    const ctl = new AbortController();
    const task = outcome(page.save(ctl.signal));
    try {
      await turn();
      expect(gate.listenerCount("release")).toBe(1);
      control.holdAfterLookup = true;
      release();
      await turn();
      expect([gate.listenerCount("release"), control.checks, control.saves]).toEqual([1, 2, 0]);
      control.holdAfterLookup = false;
      if (mode === "注销") expect(await page.logout()).toBe(200);
      if (mode === "设备移除") control.removed = true;
      if (mode === "取消") ctl.abort();
      if (mode === "到期") control.time = start + ttl;
      if (mode === "注销" || mode === "取消") expect(await sample(task)).toBe("cancelled");
      release();
      expect([await task, control.saves, control.exits]).toEqual([
        mode === "到期" ? 401 : "cancelled",
        0,
        mode === "注销" ? 1 : 0
      ]);
    } finally {
      channel.close();
      release();
      await task;
      spy?.mockRestore();
    }
  }
);

it("保存进入业务后取消，等待原写入收尾且不重投、不回传", async () => {
  const { control, channel, page, release, gate, events } = await fixture();
  control.delaySave = true;
  const ctl = new AbortController();
  const task = outcome(page.save(ctl.signal));
  try {
    await turn();
    expect([gate.listenerCount("release"), control.saves]).toEqual([1, 1]);
    ctl.abort();
    expect(await sample(task)).toBe("pending");
    release();
    expect([await task, control.saves, events]).toEqual(["cancelled", 1, []]);
  } finally {
    channel.close();
    release();
    await task;
  }
});

it("登录事务已开始才取消时等待原事务收尾，不重投或交付新引用", async () => {
  const { control, page, channel, browser, gate, release, events } = await fixture();
  const other = browser(),
    cancel = new AbortController();
  try {
    await other.init();
    events.length = 0;
    control.delayCreate = true;
    const work = outcome(other.login(cancel.signal));
    try {
      await turn();
      expect([gate.listenerCount("release"), control.verifications]).toEqual([1, 2]);
      cancel.abort();
      expect(await sample(work)).toBe("pending");
      release();
      expect([await work, control.verifications, control.logins, events]).toEqual(["cancelled", 2, 2, []]);
      expect(await other.me()).toBe(401);
      expect(await page.me()).toBe(200);
    } finally {
      release();
      await work;
    }
  } finally {
    channel.close();
  }
});
