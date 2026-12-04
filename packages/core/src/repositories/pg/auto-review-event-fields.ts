/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义审核事实校验所需的事件列。
 */
import { eventStore } from "../../db/schema.ts";

export const autoReviewEventFields = {
  eventId: eventStore.eventId,
  tenantId: eventStore.tenantId,
  projectId: eventStore.projectId,
  streamId: eventStore.streamId,
  streamRevision: eventStore.streamRevision,
  kind: eventStore.kind,
  kindVersion: eventStore.kindVersion,
  actorType: eventStore.actorType,
  actorId: eventStore.actorId,
  entityRef: eventStore.entityRef,
  payload: eventStore.payload,
  causeEventId: eventStore.causeEventId,
  gitRef: eventStore.gitRef
};
