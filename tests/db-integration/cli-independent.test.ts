/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用指定的隔离原生测试包跨进程访问真实回环、授权事务和原件，断线后按原号核对。
 */

import { it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { join, isAbsolute } from "node:path";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { z } from "zod";
import {
  createUuidV7 as uuid,
  CliGrantSchema,
  CliChatReceiptSchema,
  PendingQuestionSchema,
  CliContributionReceiptSchema
} from "@narrative-maestro/shared";
import { openCliFixture } from "./cli-fixture.ts";
import { legacyCatalog } from "./cli-legacy-catalog.ts";
import { book } from "./cli-activity-fixture.ts";
import { grantKey, catalogKey } from "./cli-session-fixture.ts";
import { readRegistration, fileHash } from "../../scripts/native/files.ts";
import { skillPath } from "../../scripts/native/skill-files.ts";
import { runChild } from "../../scripts/native-check/process.ts";
import { independentClient } from "../../scripts/native-check/single.ts";

// 仅在显式指定本次构建目录时解包。常规数据库作业不读个人安装或桌面密钥环。
const release = process.env["NM_TEST_NATIVE_BUILD"];
it.runIf(process.platform === "linux" && !!release)(
  "从仓库外启动新进程跨密钥环重启、真实交稿和退出",
  async () => {
    if (!release || !isAbsolute(release)) throw new Error("需要独立测试构建目录");
    const sums = readFileSync(join(release, "SHA256SUMS"), "utf8");
    const archive = /^([a-f0-9]{64})  (narrative-maestro-\d+\.\d+\.\d+-linux-x64\.tar\.gz)\n$/u.exec(sums);
    if (!archive?.[2]) throw new Error("未找到 Linux 原生包");
    const tar = join(release, archive[2]);
    expect(fileHash(tar) === archive[1]).toBe(true);
    let drop = false,
      missed = 0,
      writes = 0,
      calls = 0;
    const f = await openCliFixture(undefined, (_, path, status) => {
      if (path === "/api/cli/v1/session") calls++;
      if (path !== "/api/cli/v1/session" || status !== 201) return false;
      writes++;
      if (!drop) return false;
      drop = false;
      missed++;
      return true;
    });
    const dir = mkdtempSync(join(tmpdir(), "nm-single-"));
    const cwd = join(dir, "窗 台"),
      home = join(dir, "用户 工具"),
      second = join(dir, "另一个 目录");
    try {
      mkdirSync(cwd);
      mkdirSync(second);
      execFileSync("/usr/bin/tar", ["-xzf", tar], { cwd: dir });
      await runChild({
        exe: join(dir, "maestro-setup"),
        cwd,
        input: ["1", home, "2", new URL(f.origin).port, "YES", ""].join("\n")
      });
      const row = readRegistration(home);
      if (!row) throw new Error("缺少安装记录");
      const c = await independentClient(row.path, cwd);
      try {
        const a = await book(f);
        const invalid = { op: "context", session_id: uuid() };
        const beforeInput = calls;
        for (const payload of [
          invalid,
          { ...invalid, op: "status", proof: "自带" },
          JSON.stringify({ ...invalid, op: "status" }) + "\n{}\n"
        ])
          await c.error("auth status", payload, "request.validation_failed", 2);
        await c.error("auth status", { ...invalid, op: "status" }, "cli.grant_invalid");
        expect(calls).toBe(beforeInput);
        const catalog = await c.login();
        expect(await c.status(catalog.session_id)).toHaveProperty("state", "pending");
        const request = {
          pair_code: catalog.pair_code,
          session_id: catalog.session_id,
          project_ids: [a.project]
        };
        expect(await f.web(a, "/api/v1/cli-catalog-grants", request, catalogKey())).toMatchObject({
          status: 403,
          body: { error_code: "cli.scope_denied" }
        });
        await c.restart();
        expect(await c.status(catalog.session_id)).toHaveProperty("state", "pending");
        const p = await c.login();
        expect(p.session_id !== catalog.session_id && p.pair_code !== catalog.pair_code).toBe(true);
        const session_id = p.session_id;
        const question = "从另一页继续 🌱";
        const grant = await f.web(
          a,
          a.grants,
          {
            session_id,
            pair_code: p.pair_code,
            question,
            chapter_id: a.chapter,
            materials: [{ kind: "draft", id: a.chapter, revision: 2 }],
            allow: ["draft", "discussion", "review_note"],
            director_chat: true,
            expected_grant_id: null
          },
          grantKey()
        );
        expect(grant.status).toBe(201);
        const { basis_id, grant_id } = z.object({ data: CliGrantSchema }).parse(grant.body).data;
        const priorStatus = await c.status(session_id);
        expect(priorStatus).toHaveProperty("scope", "project");
        const session = { session_id };
        const listed = await c.run("project list", { ...session, op: "project.list" }, 0, undefined, second);
        expect(
          z.object({ items: z.tuple([z.object({ project_id: z.literal(a.project) })]) }).safeParse(listed)
            .success
        ).toBe(true);
        const found = await c.run("project search", { ...session, op: "project.search", q: "雾里" });
        expect(JSON.stringify(found) === JSON.stringify(listed)).toBe(true);
        const item = await c.run("project show", { ...session, op: "project.show", project_id: a.project });
        expect(
          z.object({ project_id: z.literal(a.project), title: z.literal("雾里来信") }).safeParse(item).success
        ).toBe(true);
        await c.error(
          "project show",
          { ...session, op: "project.show", project_id: uuid() },
          "cli.resource_not_found"
        );
        // 保留未消费的申请和已生效的单书委托，再在原入口补装 Skill。向导不应访问委托或改写已登记的连接。
        const beforeInstall = calls;
        await runChild({
          exe: join(dir, "maestro-setup"),
          cwd,
          input: ["5", home, "1", "YES", ""].join("\n")
        });
        const bound = readRegistration(home);
        const skill = skillPath(cwd, "antigravity");
        expect(bound?.entry).toEqual(row.entry);
        expect(bound?.skill_sha256).toBe(fileHash(skill));
        expect(calls).toBe(beforeInstall);
        const installed = readFileSync(skill, "utf8");
        for (const hidden of [
          p.pair_code,
          catalog.pair_code,
          a.token,
          session_id,
          catalog.session_id,
          question
        ])
          expect(installed.includes(hidden)).toBe(false);
        await c.restart();
        expect(JSON.stringify(await c.status(session_id)) === JSON.stringify(priorStatus)).toBe(true);
        expect(await c.status(catalog.session_id)).toHaveProperty("state", "pending");
        const context = await c.run("context", { op: "context", session_id });
        expect(
          z
            .object({
              question: z.literal(question),
              materials: z.tuple([z.object({ text: z.literal("只在原稿可见") })])
            })
            .safeParse(context).success
        ).toBe(true);
        const turn = { session_id, basis_id, expected_revision: 0 };
        const prompt = "  另一种结尾？\r\n保留海浪声。  ";
        const chat = CliChatReceiptSchema.parse(
          await c.run("director chat", {
            op: "director.chat",
            ...turn,
            operation_id: uuid(),
            content: prompt,
            client_message_id: uuid()
          })
        );
        const text = "微光。🌊  \r\n\r\n回到起点。\\n  ";
        await c.restart();
        // 另一次启动只从原委托恢复待答问题，不能依赖发问进程的回执来组装回答。
        const state = z
          .object({ pending_turn_id: z.uuid(), conversation_revision: z.number(), basis_id: z.uuid() })
          .parse(await c.status(session_id));
        const { pending_turn } = z
          .object({ pending_turn: PendingQuestionSchema })
          .parse(await c.run("director history", { op: "director.history", session_id }));
        expect(
          state.pending_turn_id === chat.turn_id &&
            pending_turn.turn_id === state.pending_turn_id &&
            pending_turn.expected_revision === state.conversation_revision &&
            pending_turn.basis_id === state.basis_id &&
            pending_turn.content === prompt.trim() &&
            chat.content === pending_turn.content
        ).toBe(true);
        await c.run("director reply", {
          op: "director.reply",
          session_id,
          basis_id: pending_turn.basis_id,
          expected_revision: pending_turn.expected_revision,
          operation_id: uuid(),
          turn_id: pending_turn.turn_id,
          executor: "antigravity",
          content: text
        });
        const history = await c.run("director history", { op: "director.history", session_id });
        expect(
          z
            .object({
              pending_turn: z.null(),
              messages: z.tuple([
                z.object({ content: z.literal(prompt.trim()) }),
                z.object({ content: z.literal(text) })
              ])
            })
            .safeParse(history).success
        ).toBe(true);
        const operation_id = uuid();
        const submit = { op: "submit", session_id, basis_id, operation_id, text, kind: "draft" };
        const before = writes;
        drop = true;
        await c.error("submit draft", submit, "system.dependency_unavailable");
        expect(missed).toBe(1);
        await c.restart();
        await c.error("submit draft", { ...submit, operation_id: uuid() }, "request.idempotency_in_progress");
        await c.error("submit draft", { ...submit, text: "不同的投稿" }, "request.idempotency_conflict");
        const recovered = CliContributionReceiptSchema.parse(await c.run("submit draft", submit));
        const receipt = { op: "receipt", session_id, operation_id };
        const original = CliContributionReceiptSchema.parse(await c.run("receipt", receipt));
        expect(recovered).toEqual(original);
        expect(original.operation_id === operation_id && original.executor === "antigravity").toBe(true);
        expect(JSON.stringify(await c.run("submit draft", submit)) === JSON.stringify(original)).toBe(true);
        const explicit = await c.run("submit draft", { ...submit, executor: "antigravity" });
        expect(JSON.stringify(explicit) === JSON.stringify(original)).toBe(true);
        expect(writes - before).toBe(1);
        const stored =
          await f.admin`SELECT body FROM cli_contributions WHERE grant_id=${grant_id} AND operation_id=${operation_id}`;
        expect(stored.length === 1 && stored[0]?.["body"] === text).toBe(true);
        await c.error("submit draft", { ...submit, text: "另外的稿件" }, "request.idempotency_conflict");
        await c.error("submit draft", { ...submit, basis_id: uuid() }, "cli.basis_changed");
        for (const kind of ["discussion", "review_note"]) {
          const added = CliContributionReceiptSchema.parse(
            await c.run("submit " + kind, { ...submit, kind, operation_id: uuid() })
          );
          expect(added.kind === kind && added.project_id === a.project).toBe(true);
        }
        const index = readFileSync(join(home, ".maestro-sessions", "checks"));
        for (const hidden of [
          text,
          p.pair_code,
          catalog.pair_code,
          a.token,
          question,
          "另一种结尾？",
          prompt.trim()
        ])
          expect(index.includes(hidden)).toBe(false);
        expect(await c.logout(session_id)).toEqual({ ended: true });
        await c.error("receipt", receipt, "cli.grant_invalid");
        expect(await c.status(catalog.session_id)).toHaveProperty("state", "pending");
        // 旧书目只供作者查阅和撤销，不能经原客户端取得书目身份。
        const archived = await legacyCatalog(f, a, request, catalogKey());
        expect(archived.status).toBe(201);
        const id = z.object({ data: z.object({ grant_id: z.uuid() }) }).parse(archived.body).data.grant_id;
        const prior = { session_id: catalog.session_id };
        await c.error("project list", { ...prior, op: "project.list" }, "cli.grant_invalid");
        await c.error("context", { ...prior, op: "context" }, "cli.grant_invalid");
        const archive = "/api/v1/cli-catalog-grants";
        expect((await f.web(a, archive)).body).toMatchObject({ data: [{ grant_id: id }] });
        expect(
          (await f.web(a, archive + "/" + id + "/revoke", {}, "cli.catalog.revoke:" + uuid())).status
        ).toBe(200);
        expect((await f.web(a, archive)).body).toMatchObject({ data: [{ grant_id: id, state: "revoked" }] });
        const [revoked] =
          await f.admin`SELECT revoked_at IS NOT NULL AS ok FROM cli_grants WHERE id=${grant_id}`;
        expect(revoked?.["ok"]).toBe(true);
        for (const change of ["revoke", "idle"]) {
          const fresh = await c.login();
          const active = await f.web(
            a,
            a.grants,
            {
              session_id: fresh.session_id,
              pair_code: fresh.pair_code,
              question,
              chapter_id: a.chapter,
              materials: [{ kind: "draft", id: a.chapter, revision: 2 }],
              allow: ["draft"],
              expected_grant_id: null
            },
            grantKey()
          );
          expect(active.status).toBe(201);
          const issued = z.object({ data: CliGrantSchema }).parse(active.body).data;
          const frame = { op: "context", session_id: fresh.session_id };
          await c.run("context", frame);
          await c.error("receipt", { ...receipt, session_id: fresh.session_id }, "cli.resource_not_found");
          if (change === "revoke") {
            const res = await f.web(
              a,
              a.grants + "/" + issued.grant_id + "/revoke",
              {},
              "cli.grant.revoke:" + uuid()
            );
            expect(res.status).toBe(200);
          } else {
            await f.admin`UPDATE cli_grants SET created_at=created_at-interval '61 minutes',
              last_author_activity_at=last_author_activity_at-interval '61 minutes',
              expires_at=expires_at-interval '61 minutes' WHERE id=${issued.grant_id}`;
          }
          const appeared = calls;
          for (let n = 0; n < 2; n++) await c.error("context", frame, "cli.grant_invalid");
          expect(calls - appeared).toBe(1);
        }
        expect(c.count()).toBeGreaterThanOrEqual(38);
        console.log(
          "真实回环和独立程序",
          c.count(),
          "个不同进程，模拟丢失响应",
          missed,
          "次，原委托查回，无重投"
        );
      } finally {
        await c.close();
      }
    } finally {
      await f.close();
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir)).toBe(false);
    }
  },
  180000
);
