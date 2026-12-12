/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以编译期断言验证 Outline 请求输入与解析后默认值的类型边界。
 */

import { OutlineCreateRequestSchema } from "@narrative-maestro/shared";
import type {
  OutlineCreateRequest,
  OutlinePatchRequest,
  ParsedOutlineCreateRequest
} from "@narrative-maestro/shared";

// wire create 允许省略 parent_id、body 和 metadata；解析后才补充默认值。
const minimalCreate: OutlineCreateRequest = { node_type: "act", title: "第一幕" };
const normalized: ParsedOutlineCreateRequest = OutlineCreateRequestSchema.parse(minimalCreate);
const body: string = normalized.body;
const parent: string | null = normalized.parent_id;
const metadata: Record<string, unknown> = normalized.metadata;

// @ts-expect-error M1 PATCH 不允许改 parent_id。
const illegalPatch: OutlinePatchRequest = { revision: 1, parent_id: null };

export { body, parent, metadata, illegalPatch };
