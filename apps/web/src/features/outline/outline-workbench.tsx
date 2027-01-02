"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在项目工作台中装配权威大纲树与节点操作会话。
 */

import { requestTimeout } from "../../api/request-timeout.ts";
import type {
  OutlineNodeResource,
  OutlineTreeNodeResource,
  OutlineTreeResponse
} from "@narrative-maestro/shared";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import * as React from "react";

import { presentApiError } from "../../api/errors.ts";
import { isTemporaryApiReadFailure } from "../../api/client.ts";
import { useFormFocus } from "../../ui/use-form-focus.ts";
import { WorkspaceLink } from "../../ui/workspace-link.tsx";
import { workspaceModulePath } from "../workspace/routes.ts";
import { AppState } from "../../ui/app-state.tsx";
import forms from "../workspace/author-forms.module.css";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import { OutlineConflictView } from "./conflict-view.tsx";
import {
  acquireOutlineCreateOwner,
  emptyOutlineCreateForm,
  type OutlineCreateController,
  type OutlineCreateState
} from "./create-controller.ts";
import { OutlineCreateFormView } from "./create-form.tsx";
import { OutlineDeleteAction } from "./delete-action.tsx";
import { detachedOutlineDeletes } from "./delete-controller.ts";
import { OutlineTree } from "./outline-tree.tsx";
import { equalOutlineJson, waitForOutlineOperation } from "./operation-utils.ts";
import { OutlinePatchFormView } from "./patch-form.tsx";
import type { OutlinePatchState } from "./patch-controller.ts";
import { createOutlineSelectionSession, type OutlineSelectionSession } from "./selection-session.ts";
import { cachedOutlineTree, findOutlineTreeNode, readFreshOutlineTree } from "./tree-refresh.ts";
import { useOutlineTree } from "./use-outline-tree.ts";
import styles from "./outline-workbench.module.css";

interface SessionEntry {
  readonly session: OutlineSelectionSession;
  readonly unsubscribe: () => void;
}

function useCreateOwner(
  projectId: string,
  client: QueryClient,
  setShowCreate: (open: boolean) => void
): {
  readonly owner: OutlineCreateController | null;
  readonly state: OutlineCreateState | null;
} {
  const [binding, setBinding] = React.useState<{
    readonly projectId: string;
    readonly client: QueryClient;
    readonly owner: OutlineCreateController;
  } | null>(null);
  React.useEffect(() => {
    const { controller: source, release } = acquireOutlineCreateOwner(projectId, client);
    // 只在接手操作时决定初始可见性。确认失败回到编辑态后仍需展示草稿和错误。
    const initial = source.getSnapshot();
    setShowCreate(initial.kind !== "editing" || initial.baseline !== null);
    let active = true;
    const owner: OutlineCreateController = {
      ...source,
      submit: () => {
        if (!active) return Promise.resolve(undefined);
        const state = source.getSnapshot();
        if (state.kind === "editing") {
          const tree = cachedOutlineTree(client, projectId);
          if (tree === undefined) return Promise.resolve(undefined);
          const parentId = state.form.parent_id;
          if (parentId !== null) {
            const parent = findOutlineTreeNode(tree, parentId);
            if (parent?.id !== parentId || parent.project_id !== projectId) return Promise.resolve(undefined);
          }
        }
        return source.submit();
      }
    };
    setBinding({ projectId, client, owner });
    return () => {
      active = false;
      release();
    };
  }, [projectId, client, setShowCreate]);
  const owner = binding?.projectId === projectId && binding.client === client ? binding.owner : null;
  const subscribe = React.useCallback(
    (listener: () => void) => (owner === null ? () => undefined : owner.subscribe(listener)),
    [owner]
  );
  const read = React.useCallback(() => owner?.getSnapshot() ?? null, [owner]);
  const state = React.useSyncExternalStore(subscribe, read, () => null);
  return { owner, state };
}

function parentsFromTree(
  tree: OutlineTreeResponse
): readonly Pick<OutlineTreeNodeResource, "id" | "title">[] {
  const parents: Pick<OutlineTreeNodeResource, "id" | "title">[] = [];
  const pending = [...tree.nodes].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    parents.push({ id: node.id, title: node.title });
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child !== undefined) pending.push(child);
    }
  }
  return parents;
}

function OutlineSelectionPane({
  panel,
  node,
  session,
  refresh
}: Readonly<{
  panel: React.RefObject<HTMLElement | null>;
  node: OutlineTreeNodeResource;
  session: OutlineSelectionSession;
  refresh: () => void;
}>): React.ReactNode {
  const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const base = state.patch.kind === "editing" ? state.patch.base : state.patch.attempt.base;
  const displayedNode = { ...base, children: node.children };
  React.useEffect(() => {
    session.syncNode(node);
  }, [node, session, state.patch]);
  return (
    <section ref={panel} tabIndex={-1} aria-label="当前段落" className={styles["editor"]}>
      <div className={styles["sectionHeading"]}>
        <div>
          <p className={styles["eyebrow"]}>当前段落</p>
          <h2>{displayedNode.title}</h2>
        </div>
        <OutlineDeleteAction
          key={state.ownerVersion}
          controller={state.deleteController}
          node={displayedNode}
          disabled={state.deleteBlocked}
        />
      </div>
      {state.error !== null ? <p role="alert">这段大纲暂时无法编辑，请重新加载。</p> : null}
      {state.authorityChanged ? (
        <div>
          <p role="alert">这段大纲已有新版本，你的修改仍留在本页。</p>
          <button type="button" onClick={session.reloadAuthoritative}>
            放弃我的修改并打开最新版本
          </button>
        </div>
      ) : null}
      <div className={styles["formPanel"]}>
        <OutlinePatchFormView
          key={state.ownerVersion}
          controller={state.patchController}
          disabled={state.patchBlocked}
        />
      </div>
      {state.patch.kind === "succeeded" && state.patch.refreshError !== null ? (
        <button type="button" onClick={refresh}>
          刷新大纲
        </button>
      ) : null}
      <OutlineConflictView controller={state.conflictController} />
    </section>
  );
}

function LocalOutlineDraft({ patch }: Readonly<{ patch: OutlinePatchState }>): React.ReactElement {
  const form = patch.kind === "editing" ? patch.form : patch.attempt.form;
  return <pre>{`标题：${form.title}\n正文：\n${form.body}\n排列顺序：${form.order_index}`}</pre>;
}

function RetainedOperation({
  entry,
  node,
  select,
  refresh,
  remove
}: Readonly<{
  entry: SessionEntry;
  node: OutlineTreeNodeResource | undefined;
  select: (id: string) => void;
  refresh: () => void;
  remove: (id: string) => void;
}>): React.ReactNode {
  const state = React.useSyncExternalStore(
    entry.session.subscribe,
    entry.session.getSnapshot,
    entry.session.getSnapshot
  );
  const id = entry.session.nodeId;
  if (state.deletion.kind === "succeeded") {
    return (
      <section className={styles["notice"]} aria-label="已确认的删除">
        <p>段落已删除{node === undefined ? "。" : "，大纲仍在更新。"}</p>
        {node === undefined ? (
          <button
            type="button"
            onClick={() => {
              remove(id);
            }}
          >
            关闭
          </button>
        ) : (
          <button type="button" onClick={refresh}>
            刷新大纲
          </button>
        )}
      </section>
    );
  }
  if (node !== undefined) {
    return (
      <section className={styles["notice"]} aria-label="待确认的段落修改">
        <p>“{node.title}”还有改动需要确认。</p>
        <button
          type="button"
          onClick={() => {
            select(id);
          }}
        >
          继续处理
        </button>
      </section>
    );
  }
  return (
    <section className={styles["notice"]} aria-label="已不在大纲中的段落">
      <p>这段内容已不在大纲里。你在本页的修改还可以复制，暂时无法保存。</p>
      <LocalOutlineDraft patch={state.patch} />
      {state.patch.kind === "outcome_unknown" ? (
        <button type="button" onClick={() => void state.patchController.checkAgain()}>
          查看操作结果
        </button>
      ) : null}
      {state.deletion.kind === "settlement_pending" ? (
        <button type="button" onClick={() => void state.deleteController.checkAgain()}>
          查看删除结果
        </button>
      ) : null}
      <OutlineConflictView controller={state.conflictController} allowLoad={false} />
    </section>
  );
}

function ProjectOutlineWorkbench({ projectId }: Readonly<{ projectId: string }>): React.ReactElement {
  const client = useQueryClient();
  const query = useOutlineTree(projectId);
  const [showCreate, setShowCreate] = React.useState(false);
  const creation = useFormFocus();
  const editing = useFormFocus();
  const create = useCreateOwner(projectId, client, setShowCreate);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const selectedRef = React.useRef<string | null>(null);
  const entries = React.useRef(new Map<string, SessionEntry>()).current;
  const mounted = React.useRef(false);
  const [, changed] = React.useReducer((value: number) => value + 1, 0);
  const [selectionError, setSelectionError] = React.useState<unknown>(null);
  const [refreshError, setRefreshError] = React.useState<unknown>(null);
  const [refreshing, setRefreshing] = React.useState(false);
  const refreshOwner = React.useRef<AbortController | null>(null);
  const handledCreate = React.useRef<string | null>(null);
  const [recoveredCreate, setRecoveredCreate] = React.useState<string | null>(null);

  const attachSession = React.useCallback(
    (node: OutlineNodeResource): void => {
      const id = node.id;
      const session = createOutlineSelectionSession(node, client, () => selectedRef.current === id);
      const unsubscribe = session.subscribe(() => {
        if (!mounted.current) return;
        if (session.getSnapshot().deletion.kind === "succeeded" && selectedRef.current === id) {
          selectedRef.current = null;
          setSelectedId(null);
        }
        changed();
      });
      entries.set(id, { session, unsubscribe });
    },
    [client, entries]
  );

  React.useEffect(() => {
    mounted.current = true;
    const detached = detachedOutlineDeletes(client, projectId);
    for (const { operation } of detached) attachSession(operation.base);
    if (detached.length > 0) changed();
    return () => {
      mounted.current = false;
      refreshOwner.current?.abort();
      for (const entry of entries.values()) {
        entry.unsubscribe();
        entry.session.dispose();
      }
      entries.clear();
    };
  }, [attachSession, client, entries, projectId]);

  const removeEntry = React.useCallback(
    (id: string): void => {
      const entry = entries.get(id);
      if (entry === undefined) return;
      entry.unsubscribe();
      entry.session.dispose();
      entries.delete(id);
      if (mounted.current) changed();
    },
    [entries]
  );

  const select = React.useCallback(
    (id: string): void => {
      const tree = cachedOutlineTree(client, projectId);
      const node = tree === undefined ? undefined : findOutlineTreeNode(tree, id);
      if (node?.id !== id || node.project_id !== projectId) {
        setSelectionError(new Error("节点已不在当前权威树中"));
        return;
      }
      const previous = selectedRef.current;
      if (!entries.has(id)) {
        try {
          attachSession(node);
        } catch (error: unknown) {
          setSelectionError(error);
          return;
        }
      }
      selectedRef.current = id;
      setSelectedId(id);
      if (previous !== null && previous !== id) {
        const oldSession = entries.get(previous)?.session;
        if (oldSession?.canEvict()) removeEntry(previous);
        else oldSession?.syncSelection();
      }
      entries.get(id)?.session.syncSelection();
      setSelectionError(null);
    },
    [attachSession, client, entries, projectId, removeEntry]
  );

  const refresh = React.useCallback((): void => {
    if (refreshOwner.current !== null) return;
    const owner = new AbortController();
    refreshOwner.current = owner;
    setRefreshing(true);
    setRefreshError(null);
    const timer = setTimeout(() => {
      owner.abort(requestTimeout(new Error("大纲读取超时")));
    }, 30_000);
    void waitForOutlineOperation(readFreshOutlineTree(client, projectId, owner.signal), owner.signal)
      .then((tree) => {
        if (!mounted.current || owner.signal.aborted) return;
        for (const [id, entry] of entries) {
          const node = findOutlineTreeNode(tree, id);
          if (node?.id === id) entry.session.syncNode(node, true);
        }
        if (create.state?.kind === "succeeded") {
          create.owner?.confirmRefresh(create.state.operation);
          setRecoveredCreate(create.state.operation.identity.idempotencyKey);
        } else if (create.state?.kind === "editing" && create.state.baseline) {
          // 冲突重读只恢复该次创建的树读取，保留原草稿和重复提交检查。
          create.owner?.confirmRefresh(create.state.baseline.operation);
        }
      })
      .catch((error: unknown) => {
        if (mounted.current && !owner.signal.aborted) setRefreshError(error);
        else if (mounted.current && owner.signal.reason instanceof Error)
          setRefreshError(owner.signal.reason);
      })
      .finally(() => {
        clearTimeout(timer);
        if (refreshOwner.current === owner) refreshOwner.current = null;
        if (mounted.current) setRefreshing(false);
      });
  }, [client, create.owner, create.state, entries, projectId]);

  const tree = query.isSuccess ? query.data : undefined;
  const selectedNode =
    tree === undefined || selectedId === null ? undefined : findOutlineTreeNode(tree, selectedId);
  const exactSelectedNode = selectedNode?.id === selectedId ? selectedNode : undefined;
  React.useEffect(() => {
    if (
      selectedId !== null &&
      tree !== undefined &&
      exactSelectedNode === undefined &&
      selectedRef.current === selectedId &&
      cachedOutlineTree(client, projectId) === tree
    ) {
      selectedRef.current = null;
      const session = entries.get(selectedId)?.session;
      if (session?.isClean()) removeEntry(selectedId);
      else session?.syncSelection();
      setSelectedId(null);
    }
  }, [client, entries, exactSelectedNode, projectId, query.fetchStatus, removeEntry, selectedId, tree]);

  React.useEffect(() => {
    if (create.state?.kind !== "succeeded") return;
    const key = create.state.operation.identity.idempotencyKey;
    if (handledCreate.current === key || create.state.refreshError !== null) return;
    const latest = cachedOutlineTree(client, projectId);
    if (latest === undefined) return;
    handledCreate.current = key;
    const created = findOutlineTreeNode(latest, create.state.node.id);
    if (created?.id === create.state.node.id) select(created.id);
  }, [client, create.state, projectId, query.fetchStatus, select, tree]);

  const startCreate = (parentId: string | null): void => {
    if (create.owner === null || create.state === null) return;
    creation.focus();
    if (create.state.kind === "succeeded") {
      if (create.state.refreshError !== null) {
        setShowCreate(true);
        return;
      }
      create.owner.startNew(parentId);
    } else if (
      create.state.kind === "editing" &&
      create.state.baseline === null &&
      equalOutlineJson(create.state.form, emptyOutlineCreateForm())
    ) {
      // 只有空白表单才从当前选中节点推断父节点，重新展开不能改写已有草稿。
      create.owner.setForm({ ...create.state.form, parent_id: parentId });
    }
    setShowCreate(true);
  };

  if (query.isPending || create.owner === null || create.state === null) {
    return (
      <AppState
        model={{
          kind: "loading",
          title: "正在加载大纲",
          description: "正在打开这本书的大纲。",
          skeletonRows: 3
        }}
      />
    );
  }
  if (query.isError || tree === undefined) {
    const presentation = presentApiError(query.error);
    if (presentation.kind === "api_error" && presentation.httpStatus === 401) {
      return (
        <AppState
          model={{
            kind: "unauthorized",
            title: "登录状态已失效",
            description: "请重新登录后查看大纲。",
            actions: []
          }}
        />
      );
    }
    if (
      presentation.kind === "api_error" &&
      presentation.errorCode === "project.not_found" &&
      presentation.httpStatus === 404
    ) {
      return (
        <AppState
          model={{
            kind: "not_found",
            title: "找不到这本书",
            description: "这本书可能已删除，或不在当前账号下。",
            actions: []
          }}
        />
      );
    }
    return (
      <>
        <AppState
          model={{
            kind: "error",
            title: "大纲加载失败",
            error: query.error,
            actions: [
              { kind: "action", id: "retry-outline", label: "刷新", intent: "primary", onSelect: refresh }
            ]
          }}
        />
        {isTemporaryApiReadFailure(query.error) &&
          [...entries.values()]
            .filter(({ session }) => !session.isClean())
            .map(({ session }) => (
              <section key={session.nodeId} className={styles["notice"]} aria-label="我写的大纲">
                <LocalOutlineDraft patch={session.getSnapshot().patch} />
              </section>
            ))}
      </>
    );
  }
  const parents = parentsFromTree(tree);
  const selectedEntry = selectedId === null ? undefined : entries.get(selectedId);
  const retained = [...entries.entries()].filter(
    ([id, entry]) => (id !== selectedId || exactSelectedNode === undefined) && !entry.session.isClean()
  );
  const recovered =
    create.state.kind === "succeeded" && recoveredCreate === create.state.operation.identity.idempotencyKey;
  return (
    <section className={`${styles["workbench"]} ${forms["forms"]}`} aria-label="大纲工作台">
      <header className={styles["header"]}>
        <div>
          <h1>大纲规划</h1>
          <p>从一幕戏、一次转折或一段故事开始。先起个标题，情节可以慢慢补。</p>
        </div>
        <div className={styles["headerActions"]}>
          <button type="button" disabled={refreshing} onClick={refresh}>
            {refreshing ? "正在刷新…" : "刷新"}
          </button>
          <button
            type="button"
            onClick={() => {
              startCreate(exactSelectedNode?.id ?? null);
            }}
            className={forms["primary"]}
          >
            新建段落
          </button>
        </div>
      </header>
      {showCreate ? (
        <section
          ref={creation.panel}
          tabIndex={-1}
          className={styles["createPanel"]}
          aria-label="新建大纲段落"
        >
          <div className={styles["sectionHeading"]}>
            <h2>{create.state.kind === "succeeded" ? "已添加段落" : "新建段落"}</h2>
            <button
              type="button"
              onClick={() => {
                setShowCreate(false);
              }}
            >
              收起
            </button>
          </div>
          {create.state.kind === "succeeded" && (recovered || create.state.refreshError === null) ? (
            <div className={forms["success"]} role="status">
              <p>已把「{create.state.node.title}」加入大纲。可以继续构思，也可以安排每章的内容。</p>
              <WorkspaceLink href={workspaceModulePath(projectId, "rules")}>前往章节安排</WorkspaceLink>
            </div>
          ) : (
            <OutlineCreateFormView
              controller={create.owner}
              parents={parents}
              treeReady={query.fetchStatus === "idle" && cachedOutlineTree(client, projectId) !== undefined}
            />
          )}
          {create.state.kind === "succeeded" ? (
            create.state.refreshError !== null ? (
              <button type="button" onClick={refresh}>
                刷新大纲
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  startCreate(exactSelectedNode?.id ?? null);
                }}
              >
                继续新建
              </button>
            )
          ) : null}
        </section>
      ) : null}
      {selectionError !== null ? <p role="alert">暂时无法打开这段内容，请重新加载大纲。</p> : null}
      {refreshError !== null ? <p role="alert">大纲刷新失败，请稍后再试。</p> : null}
      <div className={styles["layout"]} hidden={showCreate && tree.nodes.length === 0}>
        <section className={styles["treePanel"]} aria-label="大纲目录">
          <div className={styles["sectionHeading"]}>
            <h2>故事结构</h2>
            <span>{parents.length} 个段落</span>
          </div>
          {tree.nodes.length === 0 ? (
            <AppState
              model={{
                kind: "empty",
                title: "大纲还是空的",
                description: "给开头起个名字，再写下你想讲的故事。",
                actions: [
                  {
                    kind: "action",
                    id: "create-first",
                    label: "写第一段大纲",
                    intent: "primary",
                    onSelect: () => {
                      startCreate(null);
                    }
                  }
                ]
              }}
            />
          ) : (
            <OutlineTree
              nodes={tree.nodes}
              renderNode={(node) => (
                <button
                  type="button"
                  className={styles["treeNode"]}
                  aria-pressed={selectedId === node.id}
                  onClick={() => {
                    select(node.id);
                    editing.focus();
                  }}
                >
                  <span>{node.title}</span>
                  {entries.get(node.id)?.session.isClean() === false ? <small>有待确认的修改</small> : null}
                </button>
              )}
            />
          )}
        </section>
        {exactSelectedNode !== undefined && selectedEntry !== undefined ? (
          <OutlineSelectionPane
            panel={editing.panel}
            key={selectedId}
            node={exactSelectedNode}
            session={selectedEntry.session}
            refresh={refresh}
          />
        ) : (
          <section className={styles["editor"]} hidden={tree.nodes.length === 0}>
            <h2>选择一段大纲</h2>
            <p>打开段落，接着写里面的故事。</p>
          </section>
        )}
      </div>
      {retained.length > 0 ? (
        <aside className={styles["retained"]} aria-label="保留的修改">
          <h2>待确认的段落修改</h2>
          {retained.map(([id, entry]) => (
            <RetainedOperation
              key={id}
              entry={entry}
              node={findOutlineTreeNode(tree, id)}
              select={select}
              refresh={refresh}
              remove={removeEntry}
            />
          ))}
        </aside>
      ) : null}
    </section>
  );
}

export function OutlineWorkbench(): React.ReactElement {
  const project = useWorkspaceProject();
  return <ProjectOutlineWorkbench key={project.id} projectId={project.id} />;
}
