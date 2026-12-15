/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原文改动量和对话线索给出可撤销的重审建议，不改变规则判定。
 */

import { diffChars } from "diff";

export interface PublishSuggestion {
  readonly characters: number | null;
  readonly paragraphs: number | null;
  readonly reason: string | null;
}

// 先去掉相同两端，避免只在长篇中间改一字也要分配两份全文码点数组。
// 这里的下标只用于切片。边界若落在代理对中间，退回到整个码点。
function middle(a: string, b: string): [number, string, string] {
  const size = Math.min(a.length, b.length);
  let first = 0,
    tail = 0;
  while (first < size && a[first] === b[first]) first++;
  if (first > 0 && /[\uD800-\uDBFF]/u.test(a.charAt(first - 1))) first--;
  while (tail < size - first && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  if (tail > 0 && /[\uDC00-\uDFFF]/u.test(a.charAt(a.length - tail))) tail--;
  return [first, a.slice(first, a.length - tail), b.slice(first, b.length - tail)];
}

class ChangedText {
  count = 0;
  dialogue = false;
  name = false;
  #end = -1;
  #cursor: number;

  constructor(
    private readonly original: string,
    first: number
  ) {
    this.#cursor = first;
  }

  advance(text: string, changed: boolean): void {
    const start = this.#cursor;
    this.#cursor += text.length;
    if (!changed || this.count > 2) return;
    // 只检查受影响的非空段落。M1 没有结构化人物表，用人名附近常见的叙事动作作弱提示。
    for (let at = Math.max(start, this.#end + 1); at < this.#cursor && this.count <= 2; at = this.#end + 1) {
      const end = this.original.indexOf("\n", at);
      this.#end = end < 0 ? this.original.length : end;
      const line = this.original.slice(at === 0 ? 0 : this.original.lastIndexOf("\n", at - 1) + 1, this.#end);
      if (!line.trim()) continue;
      this.count++;
      if (/["“”「」『』‘’]/u.test(line)) this.dialogue = true;
      if (
        /(?:^|[\s。！？,，、：])(?:\p{Script=Han}{2,4}(?:说|问|道|答|喊|想|走|转身|点头|摇头|开口|望向|看见)|\p{Lu}\p{Ll}{1,32} (?:said|asked|replied)\b)/u.test(
          line
        )
      )
        this.name = true;
    }
  }
}

export function suggestReview(original: string, content: string): PublishSuggestion {
  if (original === content) return { characters: 0, paragraphs: 0, reason: null };
  const [start, before, after] = middle(original, content);
  // 一处替换按删除和插入中较大的码点数计。200 字替换最多需要 400 次单向改动。
  const diff = diffChars(before, after, { maxEditLength: 400, timeout: 64 });
  if (!diff) return { characters: null, paragraphs: null, reason: "改动比较未完成，请核对全文" };
  const left = new ChangedText(original, start);
  const right = new ChangedText(content, start);
  let characters = 0,
    added = 0,
    removed = 0;
  for (const chunk of diff) {
    if (!chunk.added) left.advance(chunk.value, chunk.removed);
    if (!chunk.removed) right.advance(chunk.value, chunk.added);
    if (chunk.added) added += chunk.count;
    else if (chunk.removed) removed += chunk.count;
    else {
      characters += Math.max(added, removed);
      added = removed = 0;
    }
  }
  characters += Math.max(added, removed);
  const paragraphs = Math.max(left.count, right.count);
  const reason =
    characters > 200
      ? "改动超过 200 字"
      : paragraphs > 2
        ? "改动超过两段"
        : left.dialogue || right.dialogue
          ? "改动涉及对话"
          : left.name || right.name
            ? "改动可能涉及人物名"
            : null;
  return { characters, paragraphs, reason };
}
