/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对隔离入口与作者看到的材料身份，覆盖同名、同章双版本和过时记录。
 */

import { describe, it, expect } from "vitest";
import { createUuidV7, ChapterSummarySchema, OutlineTreeNodeResourceSchema } from "@narrative-maestro/shared";
import { buildMenu, materialLabel } from "../../apps/web/src/features/cli/materials.ts";
import { showLocalCli } from "../../apps/web/src/server/local-cli.ts";
describe("本机助手的单书确认", () => {
  it("默认和生产均不展示入口", () => {
    expect(showLocalCli({ NODE_ENV: "production", LOCAL_CLI_ENABLED: "true" })).toBe(false);
    expect(showLocalCli({ NODE_ENV: "development" })).toBe(false);
    expect(showLocalCli({ NODE_ENV: "test", LOCAL_CLI_ENABLED: "1" })).toBe(false);
    expect(showLocalCli({ NODE_ENV: "development", LOCAL_CLI_ENABLED: "true" })).toBe(true);
  });
  it("同名大纲的核对文字可区分，不能以新版本的名称替换旧记录", () => {
    const project_id = createUuidV7();
    const nodes = ["北桥", "南岸"].map((body, order_index) =>
      OutlineTreeNodeResourceSchema.parse({
        id: createUuidV7(),
        title: "重逢",
        node_type: "scene",
        project_id,
        body,
        order_index,
        revision: 2,
        metadata: {},
        parent_id: null,
        children: []
      })
    );
    const menu = buildMenu(nodes, [], []);
    expect(new Set(menu.choices.map((choice) => choice.label)).size).toBe(2);
    expect(materialLabel({ kind: "outline", id: nodes[0]?.id ?? "", revision: 1 }, menu.choices)).toBe(
      "大纲 · 第1版"
    );
  });
  it("章可独立指定且不会自动共享，同一章的工作稿与正式版分别核对", () => {
    const time = "2026-06-01T00:00:00.000Z";
    const chapter = ChapterSummarySchema.parse({
      id: createUuidV7(),
      project_id: createUuidV7(),
      volume_id: createUuidV7(),
      chapter_number: 1,
      title: "风",
      status: "BACKLOG",
      draft_substate: null,
      git_ref: null,
      revision: 3,
      draft_revision: 8,
      draft_updated_at: null,
      has_unpublished_draft: false,
      created_at: time,
      updated_at: time
    });
    expect(buildMenu([], [], [chapter])).toEqual({
      choices: [],
      targets: [{ id: chapter.id, label: "第1章 风" }]
    });
    const menu = buildMenu([], [], [{ ...chapter, has_unpublished_draft: true, git_ref: "0123456" }]);
    expect(materialLabel({ kind: "draft", id: chapter.id, revision: 7 }, menu.choices, menu.targets)).toBe(
      "当前章名「第1章 风」 · 工作稿 · 第7版"
    );
    expect(
      materialLabel({ kind: "draft", id: createUuidV7(), revision: 7 }, menu.choices, menu.targets)
    ).toBe("工作稿 · 第7版");
    expect(menu.choices.map((c) => c.ref)).toEqual([
      { kind: "draft", id: chapter.id, revision: 8 },
      { kind: "chapter", id: chapter.id, revision: 3 }
    ]);
  });
});
