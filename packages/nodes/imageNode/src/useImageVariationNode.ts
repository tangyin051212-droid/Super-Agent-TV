import { inject } from "vue";
import { useNode } from "@vue-flow/core";
import type { ImageInpaint } from "./imageInpaint";

type VariationReference = { source: string; sourceHandle: string; dataType: string | string[] };

export type ImageVariationInput = {
  label: string;
  prompt: string;
  model: string;
  size: string;
  ratio: string;
  other?: Record<string, unknown>;
  nodeId?: string;
  inpaint?: ImageInpaint;
  select?: boolean;
  references?: VariationReference[];
};

export type InPlaceImageResult = { nodeId: string; edgeId: string; inPlace: true; done: Promise<void> };
export type InPlaceImageRunner = (input: ImageVariationInput) => { done: Promise<void> } | Promise<{ done: Promise<void> }>;
export const InPlaceImageRunnerKey = Symbol.for("superAgentTv.runInPlaceImageVariation");

/**
 * 图片编辑 / 局部重绘 / 光线 / 视角 / 全景统一在当前图片节点原地生成：
 * 由宿主图片生成节点通过 InPlaceImageRunnerKey 注入原地执行器，绝不新建子节点。
 */
export function useImageVariationNode() {
  const { id } = useNode();
  const inPlaceRunner = inject<InPlaceImageRunner | undefined>(InPlaceImageRunnerKey, undefined);

  return async function createVariation(input: ImageVariationInput, signal?: AbortSignal): Promise<{ nodeId: string; edgeId: string; inPlace?: boolean; done?: Promise<void> }> {
    signal?.throwIfAborted();
    if (inPlaceRunner) {
      const { done } = await inPlaceRunner(input);
      return { nodeId: id, edgeId: "", inPlace: true, done };
    }
    // 未注入执行器的兜底也只在当前节点运行，不创建任何新节点。
    throw new Error("当前环境不支持原地生成图片");
  };
}
