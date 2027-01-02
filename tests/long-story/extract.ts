/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：顺序抽取完整虚构样书，输出带版本依据的开发候选，错误时停止。
 */

import { novel, extractionPrompt, batch } from "./graph.ts";
import { infer } from "./model.ts";
const book = novel();
for (let i = 0; i < book.length; i += 6) {
  const group = book.slice(i, i + 6);
  const output = await infer("graphbuilder_extract", extractionPrompt(group));
  try {
    for (const { sourceHash, candidateHash, data } of batch(group, output))
      console.log(JSON.stringify({ sourceHash, candidateHash, data }));
  } catch (error) {
    console.error("失败样本", i, output.slice(0, 1400));
    throw error;
  }
}
