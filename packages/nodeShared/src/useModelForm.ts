import { computed, watch, type Ref } from "vue";
import formCreate, { type Rule } from "@form-create/element-ui";
import { findNodeModel, type NodeMediaModel } from "@super-agent-tv/nodes-scaffold/runtime";
import { defaultImageSize, defaultMediaRatio, pickImageSize } from "./smartMediaDefaults";

export function useModelForm(data: Ref<{ model: string; other: Record<string, unknown> }>, model: Ref<NodeMediaModel | undefined>) {
  let previousModel = data.value.model;

  watch([() => data.value.model, model], ([modelKey, selectedModel]) => {
    const sameModel = selectedModel && findNodeModel([selectedModel], previousModel);
    const values = modelKey === previousModel || sameModel ? data.value.other : {};
    previousModel = modelKey;
    if (!selectedModel) {
      if (values !== data.value.other) data.value.other = values;
      return;
    }
    data.value.other = getModelFormValues(selectedModel, values);
  }, { immediate: true, flush: "sync" });
}

export function getModelFormValues(model: NodeMediaModel, values: Record<string, unknown>, updates: Record<string, unknown> = {}) {
  const fields = new Map<string, unknown>();
  const rulesByField = new Map<string, Rule[]>();
  collectFields(formCreate.copyRules(model.rules ?? []), fields, rulesByField);
  for (const field of Object.keys(updates)) {
    if (!fields.has(field)) throw new Error(`当前模型不支持自定义配置 ${field}，请查看 getConfig 返回的模型 rules`);
    if (updates[field] === undefined) continue;
    validateRuleValue(rulesByField.get(field) ?? [], field, updates[field]);
  }
  const nextValues = { ...values, ...updates };
  return Object.fromEntries([...fields].map(([field, value]) => [field, nextValues[field] !== undefined ? nextValues[field] : value]));
}

/** 按 form-create rules 的 options、min/max、输入类型校验显式传入的 other 参数，提前拦截拼错的档位。 */
function validateRuleValue(rules: Rule[], field: string, value: unknown) {
  if (!rules.length) return;
  const errors: string[] = [];
  for (const rule of rules) {
    const problem = checkSingleRule(rule, value);
    if (!problem) return;
    errors.push(problem);
  }
  throw new Error(`自定义参数 ${field} 取值无效：${errors[0]}（收到 ${JSON.stringify(value)}）`);
}

function checkSingleRule(rule: Rule, value: unknown): string | null {
  const type = String((rule as { type?: unknown }).type ?? "").toLowerCase();
  const props = (rule.props ?? {}) as Record<string, unknown>;
  const rawOptions = (rule as { options?: unknown }).options;
  const options = Array.isArray(rawOptions) ? rawOptions.filter(item => item && typeof item === "object" && "value" in item) : [];
  const allowCustom = props.allowCreate === true || props["allow-create"] === true;
  if (options.length && !allowCustom) {
    const allowed = options.map(option => (option as { value: unknown }).value);
    const matches = (item: unknown) => allowed.some(option => Object.is(option, item) || JSON.stringify(option) === JSON.stringify(item));
    const valid = Array.isArray(value) ? value.every(matches) : matches(value);
    if (!valid) return `可选值为 ${allowed.map(option => JSON.stringify(option)).join("、")}`;
    return null;
  }
  if (type === "inputnumber" || type === "el-input-number" || type === "number" || type === "slider" || type === "el-slider") {
    if (typeof value !== "number" || !Number.isFinite(value)) return "必须为有限数字";
    if (typeof props.min === "number" && value < props.min) return `不能小于 ${props.min}`;
    if (typeof props.max === "number" && value > props.max) return `不能大于 ${props.max}`;
    return null;
  }
  if (type === "switch" || type === "el-switch") {
    if (props.activeValue !== undefined || props.inactiveValue !== undefined) {
      return Object.is(value, props.activeValue) || Object.is(value, props.inactiveValue) ? null : `须为 ${JSON.stringify(props.activeValue)} 或 ${JSON.stringify(props.inactiveValue)}`;
    }
    return typeof value === "boolean" ? null : "须为布尔值 true 或 false";
  }
  if (type === "input" || type === "el-input" || type === "textarea") {
    if (typeof value !== "string") return "须为字符串";
    if (typeof props.maxlength === "number" && value.length > props.maxlength) return `长度不能超过 ${props.maxlength} 字符`;
  }
  return null;
}

export function useImageModelForm(data: Ref<{ model: string; other: Record<string, unknown>; size: string; ratio: string }>, model: Ref<NodeMediaModel | undefined>) {
  useModelForm(data, model);
  const sizeOptions = computed(() => model.value?.imageSizes?.length ? model.value.imageSizes : [defaultImageSize]);
  const ratioOptions = computed(() => model.value?.imageRatios?.length ? model.value.imageRatios : [defaultMediaRatio]);
  watch(model, choice => {
    if (!choice) return;
    // 分辨率默认 1K：模型不支持时取最接近 1K 的档位。
    if (!sizeOptions.value.includes(data.value.size)) data.value.size = pickImageSize(sizeOptions.value);
    if (!ratioOptions.value.includes(data.value.ratio)) data.value.ratio = ratioOptions.value.includes(defaultMediaRatio) ? defaultMediaRatio : ratioOptions.value[0]!;
  }, { flush: "sync" });
  return { sizeOptions, ratioOptions };
}

function collectFields(rules: unknown, fields: Map<string, unknown>, rulesByField?: Map<string, Rule[]>) {
  if (!Array.isArray(rules)) return;
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    const item = rule as Rule;
    if (typeof item.field === "string") {
      fields.set(item.field, item.value);
      if (rulesByField) rulesByField.set(item.field, [...(rulesByField.get(item.field) ?? []), item]);
    }
    collectFields(item.children, fields, rulesByField);
    if (Array.isArray(item.control)) {
      for (const control of item.control) collectFields(control?.rule, fields, rulesByField);
    }
  }
}
