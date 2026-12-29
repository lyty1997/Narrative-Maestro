/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅按指定环境复核本次运行的 Vitest JSON 报告，缺参、结果损坏或缺少证据均失败。
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { profile, requireMatrix } from "./required-matrix.ts";

const [target, file] = z.tuple([profile, z.string().min(1)]).parse(process.argv.slice(2));
const separate = requireMatrix(JSON.parse(readFileSync(file, "utf8")), target);
for (const name of separate) console.log("本环境未执行，须单独核验 " + name);
console.log("已核对 " + target + " 必测用例");
