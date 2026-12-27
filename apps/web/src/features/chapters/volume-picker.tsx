/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按当前作品目录显示卷号和卷名，选择分卷时保留创建与筛选各自的缺省含义。
 */

"use client";

import * as React from "react";
import type { CatalogVolume } from "@narrative-maestro/shared";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { fetchVolumeList, volumeName } from "./api.ts";

export type VolumeList = readonly CatalogVolume[];
type Reading = Readonly<{ projectId: string; items: VolumeList | null; attempt: number }>;

export function useVolumes(projectId: string | null): Readonly<{
  items: VolumeList | null | undefined;
  retry: () => void;
}> {
  const [reading, setReading] = React.useState<Reading>();
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    if (!projectId) return;
    const owner = new AbortController();
    const finish = (items: VolumeList | null) => {
      if (!owner.signal.aborted) setReading({ projectId, items, attempt });
    };
    void fetchVolumeList(projectId, createQueryOperationContextOwner()(owner.signal)).then(finish, () => {
      finish(null);
    });
    return () => {
      owner.abort();
    };
  }, [projectId, attempt]);
  const items = reading?.projectId === projectId && reading.attempt === attempt ? reading.items : undefined;
  return {
    items,
    retry: () => {
      setAttempt((n) => n + 1);
    }
  };
}

export function findVolume(items: VolumeList | null | undefined, id: string): CatalogVolume | undefined {
  return items?.find((volume) => volume.volume_id.toLowerCase() === id.toLowerCase());
}

export function volumeLabel(items: VolumeList | null | undefined, id: string): string {
  const selected = findVolume(items, id);
  if (selected) return volumeName(selected);
  return items === undefined ? "正在查找分卷…" : "暂时无法确认分卷";
}

export function VolumePicker({
  volumes,
  value,
  change,
  mode
}: Readonly<{
  volumes: VolumeList | null | undefined;
  value: string;
  change: (id: string) => void;
  mode: "create" | "filter";
}>): React.ReactElement {
  const id = React.useId();
  const selected = value ? findVolume(volumes, value) : undefined;
  return (
    <div>
      <label htmlFor={id}>{mode === "create" ? "所属分卷" : "按分卷筛选"}</label>
      <select
        id={id}
        value={selected?.volume_id ?? value}
        onChange={(event) => {
          change(event.currentTarget.value);
        }}
      >
        <option value="">{mode === "create" ? "默认卷" : "全部分卷"}</option>
        {value && !selected ? (
          <option value={value} disabled>
            {volumeLabel(volumes, value)}
          </option>
        ) : null}
        {volumes?.map((volume) => (
          <option key={volume.volume_id} value={volume.volume_id}>
            {volumeName(volume)}
          </option>
        ))}
      </select>
    </div>
  );
}
