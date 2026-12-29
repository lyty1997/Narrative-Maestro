/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：两端共用的虚构夹具和发码约束，不加载 Windows 桌面或 MCP 客户端。
 */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { guard, type Owner } from "./lab.ts";

export const actors = ["a", "b"] as const;
export type Actor = (typeof actors)[number];
const book = z.strictObject({
  project: z.uuid(),
  chapter: z.uuid(),
  revision: z.int().positive(),
  title: z.string(),
  draft: z.string()
});
const author = z.strictObject({
  email: z.email(),
  workspace: z.string(),
  book,
  tenant: z.uuid(),
  account: z.uuid()
});
export const dataset = z.strictObject({ a: author, b: author, second: book });
export type Dataset = z.infer<typeof dataset>;

export function creativeTitle(run: string) {
  guard(/^[a-f0-9]{24}$/u.test(run));
  return "雾港来信·" + run;
}

// 不接收任意故事或账号。控制端与夹具端独立计算期望，只有数据库分配的 ID 由夹具返回。
export function sample(run: string, key: Actor | "second") {
  guard(/^[a-f0-9]{24}$/u.test(run));
  return {
    revision: 1,
    title: (key === "second" ? "潮间站" : "雾岛电台") + "·" + run,
    draft: "雨停时，记录员在黑匣子里找到了第七份航海日志。〔" + run + "-" + key + "〕"
  };
}
export function verifyDataset(o: Pick<Owner, "run">, value: unknown) {
  const data = dataset.parse(value);
  const { a, b, second } = data;
  guard(a.account !== b.account && a.tenant !== b.tenant);
  for (const k of actors) {
    guard(
      data[k].email === "nm-" + k + "-" + o.run + "@example.invalid" &&
        data[k].workspace === "nm-" + k + "-" + o.run
    );
  }
  const books = [a.book, b.book, second];
  guard(new Set(books.map((x) => x.project)).size === 3 && new Set(books.map((x) => x.chapter)).size === 3);
  for (const k of [...actors, "second"] as const) {
    const { title, revision, draft } = k === "second" ? second : data[k].book;
    guard(isDeepStrictEqual({ title, revision, draft }, sample(o.run, k)));
  }
  return data;
}
export const codes = z
  .strictObject({
    pairing: z.string().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u),
    setup: z.string().regex(/^[a-zA-Z0-9_-]{22}$/u),
    old: z.string().regex(/^[a-zA-Z0-9_-]{22}$/u)
  })
  .refine((c) => c.old !== c.setup);
