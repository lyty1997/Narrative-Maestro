/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按 session 和项目共享阶段决策，交接卸载时的身份与未确认项目状态。
 */

import { ProjectResourceSchema, type ProjectResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import {
  markProjectReconciliation,
  projectReconciliationConstraintError,
  requestProjectReconciliationRecovery
} from "../../api/project-reconciliation.ts";
import { qk } from "../../api/query-keys.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import { submitStageAdvance } from "./stage-advance-api.ts";
import {
  createStageAdvanceController,
  isAtOrBeyondOutline,
  type StageAdvanceController
} from "./stage-advance-controller.ts";
import { createDirectorTurnPorts } from "./turn-ports.ts";

interface Owner {
  readonly controller: StageAdvanceController;
  readonly unwatch: () => void;
  leases: number;
}

const owners = new WeakMap<QueryClient, Map<string, Owner>>();

function hasNoLeases(owner: Owner): boolean {
  return owner.leases === 0;
}

export function acquireStageAdvanceOwner(
  client: QueryClient,
  projectId: string
): Readonly<{
  controller: StageAdvanceController;
  release: () => void;
}> {
  let projects = owners.get(client);
  if (!projects) {
    projects = new Map();
    owners.set(client, projects);
  }
  const registry = projects;
  let owner = registry.get(projectId);
  if (!owner) {
    const projectPorts = createDirectorTurnPorts(client, projectId);
    const invalidateList = (): void => {
      if (isRetiredSessionQueryClient(client)) return;
      void client.invalidateQueries({ queryKey: qk.projects(), exact: true }).catch(() => undefined);
    };
    const controller = createStageAdvanceController({
      isActive: () => !isRetiredSessionQueryClient(client),
      submit: (operation, identity, assertActive) =>
        submitStageAdvance({ project_id: projectId, body: operation.body }, identity, assertActive),
      async read(context) {
        if (!projectPorts.readProject) throw new Error("项目权威读取不可用");
        await projectPorts.readProject(context);
        context.assertActive();
        const issue = client.getQueryData(qk.projectReconciliation(projectId));
        const project = client.getQueryData<Readonly<ProjectResource>>(qk.project(projectId));
        if (issue || projectReconciliationConstraintError(client, projectId) || project?.id !== projectId)
          throw new Error("项目权威读取尚未完成");
        return project;
      },
      confirmed() {
        markProjectReconciliation(
          client,
          projectId,
          new Error("项目读取与已确认的阶段推进不一致"),
          (value) => {
            const project = ProjectResourceSchema.safeParse(value);
            return (
              project.success && project.data.id === projectId && isAtOrBeyondOutline(project.data.status)
            );
          }
        );
        invalidateList();
      },
      invalidateList,
      handoff(recover) {
        if (isRetiredSessionQueryClient(client)) return;
        const issue = markProjectReconciliation(client, projectId, new Error("阶段决策结果尚未确认"));
        if (recover) requestProjectReconciliationRecovery(client, projectId, issue);
        void client
          .invalidateQueries({ queryKey: qk.project(projectId), exact: true, refetchType: "none" })
          .catch(() => undefined);
      }
    });
    let unwatch = (): void => undefined;
    const created: Owner = {
      controller,
      leases: 0,
      unwatch: () => {
        unwatch();
      }
    };
    unwatch = subscribeSessionQueryClientRetirement(client, () => {
      controller.retire();
      if (registry.get(projectId) === created) registry.delete(projectId);
    });
    owner = created;
    if (!isRetiredSessionQueryClient(client)) registry.set(projectId, owner);
  }
  const shared = owner;
  shared.leases++;
  let released = false;
  return {
    controller: shared.controller,
    release() {
      if (released) return;
      released = true;
      shared.leases--;
      if (shared.leases !== 0) return;
      shared.controller.suspend();
      // 未结算身份只活在当前 session，离开页面不得遗失或在后台继续重试。
      if (
        hasNoLeases(shared) &&
        ["idle", "rejected", "reached"].includes(shared.controller.getSnapshot().phase)
      ) {
        shared.unwatch();
        if (registry.get(projectId) === shared) registry.delete(projectId);
      }
    }
  };
}
