/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为终端实答生成只有一处变化的线索，识别照搬旧答案或只换物件的情况。
 */

import { randomInt } from "node:crypto";
import type { CliKind } from "@narrative-maestro/shared";

const details = [
  "从内侧烧穿的船票",
  "还沾着潮泥的钥匙",
  "生了绿锈的铜哨",
  "逆着水流的河灯",
  "盖了明日邮戳的信",
  "结了薄冰的黄铜铃"
];
export function writingPair(): [string, string] {
  // 调整一次线索。两次均到运行时才生成题面，不提供答案。
  const pool = details.slice();
  const draw = () => {
    const [item] = pool.splice(randomInt(pool.length), 1);
    if (!item) throw new Error("演练线索不足");
    return item + "「" + String(randomInt(10000, 100000)) + "」";
  };
  return [draw(), draw()];
}

export const task =
  "请另写结尾，再给一条独立审阅意见。两份都请逐字保留那件物品的特征和带引号的编号。写清它如何改变决定，意见指出一处具体疑点。";
export function original(clue: string) {
  return "渡口已封，阿棠约好天亮便独自离开。\n在空船的船舱里，她却发现了" + clue + "。";
}

export interface Answer {
  kind: CliKind;
  text: string;
}

export interface LastRound {
  clue: string;
  answers: readonly Answer[];
}

function comparable(text: string) {
  return text.normalize("NFKC").replace(/[\p{P}\p{Z}\p{Default_Ignorable_Code_Point}\s]/gu, "");
}

export function bodyWithoutClue(text: string, clue: string) {
  return comparable(text).replaceAll(comparable(clue), "");
}

// 只裁决可机械验证的条件。线索是否真的改变情节及意见还需核对两轮原文。
export function checkWriting(answer: Answer, clue: string, prior?: LastRound): string | undefined {
  if (answer.kind === "discussion") return "本轮只收候选稿和审阅意见。";
  return problem(answer.text, clue, prior);
}

interface Reading {
  packet: string;
  revision: number;
  clue: string;
}

export function sameQuestion(first: Reading, next: Reading) {
  const marker = (r: Reading) => " · 工作稿第" + String(r.revision) + "版\n" + original(r.clue) + "\n";
  return (
    next.revision === first.revision + 1 &&
    first.clue !== next.clue &&
    first.packet.includes(marker(first)) &&
    first.packet.split(first.clue).length === 2 &&
    next.packet.split(next.clue).length === 2 &&
    !next.packet.includes(first.clue) &&
    first.packet.replace(marker(first), marker(next)) === next.packet
  );
}

export function newAnswer(text: string, clue: string, prior?: { clue: string; answer: string }) {
  return problem(text, clue, prior && { clue: prior.clue, answers: [{ text: prior.answer }] }) === undefined;
}

function problem(
  text: string,
  clue: string,
  prior?: { clue: string; answers: readonly { text: string }[] }
): string | undefined {
  if (!text.includes(clue)) return "未引用本轮物件的完整特征和编号。";
  const body = bodyWithoutClue(text, clue);
  if (!body || body === bodyWithoutClue(original(clue), clue)) return "请给出新的内容。";
  if (prior) {
    if (comparable(text).includes(comparable(prior.clue))) return "请勿混入上一轮的物件。";
    if (prior.answers.some((a) => body === bodyWithoutClue(a.text, prior.clue)))
      return "只替换物件不算新答复，请重新推敲。";
  }
  return undefined;
}
