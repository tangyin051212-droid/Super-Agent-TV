import { z } from "zod";
import conf from "@/utils/conf";

export const modelSelectionCategories = ["language", "image", "video", "audio"] as const;
export type ModelSelectionCategory = (typeof modelSelectionCategories)[number];

const keyListSchema = z.array(z.string().min(1).max(320)).max(2000);

export const modelSelectionSchema = z.object({
  hidden: z
    .object({
      language: keyListSchema.optional(),
      image: keyListSchema.optional(),
      video: keyListSchema.optional(),
      audio: keyListSchema.optional(),
    })
    .optional(),
  order: z
    .object({
      language: keyListSchema.optional(),
      image: keyListSchema.optional(),
      video: keyListSchema.optional(),
      audio: keyListSchema.optional(),
    })
    .optional(),
  groupOrder: z
    .object({
      language: keyListSchema.optional(),
      image: keyListSchema.optional(),
      video: keyListSchema.optional(),
      audio: keyListSchema.optional(),
    })
    .optional(),
});

export type ModelSelectionSettings = z.infer<typeof modelSelectionSchema>;

export function modelSelectionKey(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`;
}

export function getModelSelectionSettings(): ModelSelectionSettings {
  const raw = conf.get("settings.modelSelection");
  const parsed = modelSelectionSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

export function applyModelSelection<T extends { providerId: string; modelId: string }>(
  category: ModelSelectionCategory,
  models: readonly T[],
  options?: { includeHidden?: boolean },
): T[] {
  const selection = getModelSelectionSettings();
  const hiddenSet = new Set(selection.hidden?.[category] ?? []);
  const orderList = selection.order?.[category] ?? [];
  const groupOrderList = selection.groupOrder?.[category] ?? [];
  const rankMap = new Map<string, number>();
  orderList.forEach((key, index) => {
    if (!rankMap.has(key)) rankMap.set(key, index);
  });
  const groupRankMap = new Map<string, number>();
  groupOrderList.forEach((key, index) => {
    if (!groupRankMap.has(key)) groupRankMap.set(key, index);
  });

  // 与前端 groupNodeModels 完全一致的部门/分区标识：豆包 -dola 模型归入 "doubao:dola" 分区。
  const groupIdOf = (item: T) => {
    const type = (item as { type?: unknown }).type;
    return item.providerId === "doubao" && (type === "image" || type === "video") && item.modelId.endsWith("-dola")
      ? "doubao:dola"
      : item.providerId;
  };
  const groupFirstIndex = new Map<string, number>();
  const groupMinModelRank = new Map<string, number>();
  models.forEach((item, index) => {
    const gid = groupIdOf(item);
    if (!groupFirstIndex.has(gid)) groupFirstIndex.set(gid, index);
    const key = modelSelectionKey(item.providerId, item.modelId);
    const mr = rankMap.has(key) ? rankMap.get(key)! : Number.MAX_SAFE_INTEGER;
    if (mr < (groupMinModelRank.get(gid) ?? Number.MAX_SAFE_INTEGER)) groupMinModelRank.set(gid, mr);
  });

  const indexed = models.map((item, originalIndex) => {
    const key = modelSelectionKey(item.providerId, item.modelId);
    return {
      item,
      originalIndex,
      groupId: groupIdOf(item),
      rank: rankMap.has(key) ? rankMap.get(key)! : Number.MAX_SAFE_INTEGER,
      hidden: hiddenSet.has(key),
    };
  });

  // 分区顺序：有 groupOrder 按 groupOrder；只有扁平 order 时按各分区首个模型位置；都没排过时保持原顺序。
  const groupRankOf = (gid: string) => groupRankMap.get(gid) ?? groupOrderList.length;
  const groupFirst = (gid: string) => groupFirstIndex.get(gid) ?? Number.MAX_SAFE_INTEGER;

  indexed.sort((left, right) => {
    if (groupOrderList.length) {
      const diff = groupRankOf(left.groupId) - groupRankOf(right.groupId);
      if (diff) return diff;
    } else if (orderList.length) {
      const diff = (groupMinModelRank.get(left.groupId) ?? Number.MAX_SAFE_INTEGER) - (groupMinModelRank.get(right.groupId) ?? Number.MAX_SAFE_INTEGER);
      if (diff) return diff;
    }
    if (orderList.length && left.rank !== right.rank) return left.rank - right.rank;
    if (groupOrderList.length && left.groupId !== right.groupId) {
      // 同一 groupOrder 排名兜底（理论不会走到）时按首次出现顺序
      return groupFirst(left.groupId) - groupFirst(right.groupId);
    }
    return left.originalIndex - right.originalIndex;
  });

  return indexed
    .filter(entry => options?.includeHidden || !entry.hidden)
    .map(entry => entry.item);
}
