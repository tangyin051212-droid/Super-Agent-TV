type CatalogModel = { providerId: string; modelId: string; providerLabel?: string; type?: string };

export type ModelSelectionPreferences = {
  hidden?: Partial<Record<"language" | "image" | "video" | "audio", string[]>>;
  order?: Partial<Record<"language" | "image" | "video" | "audio", string[]>>;
  groupOrder?: Partial<Record<"language" | "image" | "video" | "audio", string[]>>;
};

const preferencesKey = Symbol.for("superAgentTv.modelSelectionPreferences.v1");
const preferencesHost = globalThis as typeof globalThis & { [preferencesKey]?: ModelSelectionPreferences };

export function setModelSelectionPreferences(preferences: ModelSelectionPreferences | undefined) {
  preferencesHost[preferencesKey] = preferences ? {
    hidden: preferences.hidden ? { ...preferences.hidden } : undefined,
    order: preferences.order ? { ...preferences.order } : undefined,
    groupOrder: preferences.groupOrder ? { ...preferences.groupOrder } : undefined,
  } : undefined;
}

export function getModelSelectionPreferences() {
  return preferencesHost[preferencesKey];
}

export function modelSelectionKey(providerId: string, modelId: string) {
  return `${providerId}:${modelId}`;
}

export type ModelSelectionCategory = "language" | "image" | "video" | "audio";

function categoryOf(models: readonly CatalogModel[]): ModelSelectionCategory {
  const type = models[0]?.type;
  return type === "image" || type === "video" || type === "audio" ? type : "language";
}

function isDoubaoMedia(model: CatalogModel) {
  return model.providerId === "doubao" && (model.type === "image" || model.type === "video");
}

function modelGroupId(model: CatalogModel) {
  // 豆包和 Dola 共用供应商，分区仅用于展示，不能改变模型调用和隐藏设置的标识。
  return isDoubaoMedia(model) && model.modelId.endsWith("-dola") ? "doubao:dola" : model.providerId;
}

function ranks(keys: readonly string[]) {
  const map = new Map<string, number>();
  keys.forEach((key, index) => {
    if (!map.has(key)) map.set(key, index);
  });
  return (key: string) => map.get(key) ?? keys.length;
}

export function groupNodeModels<T extends CatalogModel>(models: readonly T[], order: readonly string[] = [], groupOrder: readonly string[] = []) {
  if (!order.length && !groupOrder.length && models.length) {
    const preferences = getModelSelectionPreferences();
    const category = categoryOf(models);
    order = preferences?.order?.[category] ?? [];
    groupOrder = preferences?.groupOrder?.[category] ?? [];
  }
  const groups = [...Map.groupBy(models, modelGroupId)].map(([id, items]) => {
    const first = items[0]!;
    const label = isDoubaoMedia(first) ? (id === "doubao:dola" ? "Dola" : "豆包") : first.providerLabel || first.providerId;
    return { id, label, models: items };
  });
  if (order.length) {
    const rank = ranks(order);
    const modelRank = (model: T) => rank(modelSelectionKey(model.providerId, model.modelId));
    for (const group of groups) group.models.sort((a, b) => modelRank(a) - modelRank(b));
    // 旧设置只有扁平顺序，按各区第一个已排序模型的位置还原分区顺序。
    if (!groupOrder.length) groups.sort((a, b) => modelRank(a.models[0]!) - modelRank(b.models[0]!));
  }
  if (groupOrder.length) {
    const rank = ranks(groupOrder);
    groups.sort((a, b) => rank(a.id) - rank(b.id));
  }
  return groups;
}

/**
 * 取「设置 → 模型选择」排序后的第一个模型。
 * 节点在配置为空、参考组合变化、切换账号导致候选列表重建时都用它兜底，
 * 这样置顶的模型才会真正成为默认模型，而不是服务端列表的第一项。
 */
export function pickOrderedModel<T extends CatalogModel>(models: readonly T[]): T | undefined {
  const first = models[0];
  if (!first) return undefined;
  const groups = groupNodeModels(models);
  for (const group of groups) {
    const candidate = group.models[0];
    if (candidate) return candidate;
  }
  return first;
}

/** 用户是否在「设置 → 模型选择」里置顶或拖动过。 */
export function hasCustomModelOrder(models: readonly CatalogModel[]) {
  if (!models.length) return false;
  const preferences = getModelSelectionPreferences();
  const category = categoryOf(models);
  return !!preferences?.order?.[category]?.length || !!preferences?.groupOrder?.[category]?.length;
}

/**
 * 节点新建或所选模型失效时的默认模型。
 * ACT: 置顶必须真正生效——用户在设置里排过序（置顶、拖动）时，默认模型取排序后的第一个，
 * 不能再被「上次手动选择的模型」盖掉；只有完全没排过序时才沿用上次的手动选择。
 */
export function pickDefaultModel<T extends CatalogModel>(models: readonly T[], remembered?: T): T | undefined {
  const ordered = pickOrderedModel(models);
  if (hasCustomModelOrder(models)) return ordered ?? remembered;
  return remembered ?? ordered;
}

