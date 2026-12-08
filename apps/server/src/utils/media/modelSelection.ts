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
  const rankMap = new Map<string, number>();
  orderList.forEach((key, index) => {
    if (!rankMap.has(key)) rankMap.set(key, index);
  });

  const indexed = models.map((item, originalIndex) => {
    const key = modelSelectionKey(item.providerId, item.modelId);
    return {
      item,
      originalIndex,
      rank: rankMap.has(key) ? rankMap.get(key)! : Number.MAX_SAFE_INTEGER,
      hidden: hiddenSet.has(key),
    };
  });

  indexed.sort((left, right) => (left.rank !== right.rank ? left.rank - right.rank : left.originalIndex - right.originalIndex));

  return indexed
    .filter(entry => options?.includeHidden || !entry.hidden)
    .map(entry => entry.item);
}
