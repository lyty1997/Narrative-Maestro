/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将真实终端的读题、交回和回执指令传给前台工具，核对授权、原件和逐项收据。
 */

import assert from "node:assert/strict";
import { CliContextSchema, CliContributionReceiptSchema, type CliStatus } from "@narrative-maestro/shared";
import type { Command, Foreground } from "../maestro/commands.ts";
import type { FailureResult } from "../maestro/transport.ts";
import { bodyWithoutClue, checkWriting, type LastRound, original, task } from "./cli-clues.ts";
import type { Product } from "./cli-approval.ts";
import { confirm, type Terminal } from "./cli-terminal.ts";

export interface ConsoleSession {
  foreground: Foreground;
  stream: AsyncIterator<Command | FailureResult>;
}

export async function readCommand(session: ConsoleSession) {
  const row = await session.stream.next();
  if (row.done || ("op" in row.value && row.value.op === "exit"))
    throw new Error("演练未完成，已停止。未交回的内容不会发送。");
  if ("error_code" in row.value) return undefined;
  return row.value;
}

export async function takeWriting(
  session: ConsoleSession,
  t: Terminal,
  grant: CliStatus,
  clue: string,
  prior?: LastRound
) {
  const { foreground } = session;
  const print = foreground.print;
  delete foreground.basisId;
  const products: Product[] = [];
  const verified = new Set<string>();
  await print("请输入 context 读取这次获准的工作稿。");
  for (;;) {
    const command = await readCommand(session);
    if (command?.op === "context") {
      const reading = CliContextSchema.parse(await t.send(command));
      const material = reading.materials[0];
      assert.ok(
        reading.basis_id === grant.basis_id &&
          reading.question === task &&
          reading.materials.length === 1 &&
          material?.kind === "draft" &&
          material.id === grant.chapter_id &&
          material.revision === grant.materials[0]?.revision &&
          material.text === original(clue),
        "交付原件与本次授权不符"
      );
      foreground.basisId = reading.basis_id;
      // 仅显示已逐字核对的演练样本，不能将外部返回的任意正文打印到终端。
      await print(reading.question + "\n【获准的工作稿】\n" + material.text);
      await print("分别输入 submit 候选稿 加正文、submit 审阅意见 加意见。每份用 receipt 加对应操作号核对。");
      continue;
    }
    if (command?.op === "submit" && foreground.basisId) {
      assert.equal(command.basis_id, grant.basis_id);
      const problem = checkWriting(command, clue, prior);
      if (problem) {
        await print("已拒绝，未发送。" + problem);
        continue;
      }
      if (
        products.some(
          (item) =>
            item.receipt.kind === command.kind ||
            bodyWithoutClue(item.text, clue) === bodyWithoutClue(command.text, clue)
        )
      ) {
        await print("同一类只交一次。候选稿和意见要各自作答。");
        continue;
      }
      const receipt = CliContributionReceiptSchema.parse(await t.send(command));
      assert.equal(receipt.operation_id, command.operation_id);
      assert.equal(receipt.kind, command.kind);
      assert.equal(receipt.basis_id, grant.basis_id);
      assert.equal(receipt.chapter_id, grant.chapter_id);
      assert.equal(receipt.project_id, grant.project_id);
      products.push({ receipt, text: command.text });
      await print(
        (receipt.kind === "draft" ? "候选稿" : "审阅意见") + "已交回。请核对 receipt " + receipt.operation_id
      );
      continue;
    }
    if (command?.op === "receipt") {
      const product = products.find((p) => p.receipt.operation_id === command.operation_id);
      if (!product) {
        await print("没有这次提交的操作号，请按原号核对。");
        continue;
      }
      await confirm(t, product.receipt);
      verified.add(command.operation_id);
      await print(product.receipt.kind === "draft" ? "候选稿回执一致。" : "审阅意见回执一致。");
      if (verified.size === 2) return products;
      continue;
    }
    await print("请先用 context 读题，再用 submit 和 receipt 分别交回并核对两份内容。");
  }
}
