import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { translateError } from "@/lib/i18n";
import u from "@/utils";

const selection = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().positive(),
  height: z.number().positive(),
});
const dimension = z.number().int().positive().max(32768).optional();

export default Router().post("/", validateFields({
  workflowId: z.string().min(1).max(512).optional(),
  providerId: z.literal("comfyui").optional(),
  modelId: z.string().min(1).max(512).optional(),
  hasBaseImage: z.boolean().optional(),
  mjStyle: z.boolean().optional(),
  size: z.enum(["1K", "2K", "3K", "4K"]).optional(),
  prompt: z.string().max(20000),
  image: z.string().min(1).optional(),
  baseReference: z.string().regex(/^图片[1-9]\d*$/).optional(),
  references: z.array(z.object({ label: z.string().regex(/^图片[1-9]\d*$/), image: z.string().min(1) })).max(15).optional(),
  placements: z.array(selection.extend({ label: z.string().regex(/^图片[1-9]\d*$/) })).max(15).optional(),
  enhancerImage: z.string().min(1).optional(),
  enhancePrompt: z.boolean().optional(),
  selection: selection.optional(),
  regions: z.array(selection.extend({
    kind: z.enum(["object", "text"]).optional(),
    prompt: z.string().max(20000),
    text: z.string().max(20000).optional(),
    palette: z.array(z.string().regex(/^#[a-fA-F0-9]{6}$/)).max(8).optional(),
    character: z.boolean().optional(),
  })).optional(),
  ratio: z.string().max(32).optional(),
  imageWidth: dimension,
  imageHeight: dimension,
  canvasWidth: dimension,
  canvasHeight: dimension,
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  if (res.destroyed) abort();
  const stream = req.get("Accept")?.toLowerCase().includes("application/x-ndjson");
  if (stream) {
    res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
  }
  const send = (event: object) => {
    if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };
  const heartbeat = stream ? setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write("\n");
  }, 20000) : undefined;
  try {
    controller.signal.throwIfAborted();
    const result = await u.comfy.generateRegion(req.body, controller.signal, stream ? progress => send({ type: "progress", progress }) : undefined);
    if (stream) send({ type: "result", data: result });
    else res.json(success(result));
  } catch (error) {
    if (!stream) throw error;
    send({ type: "error", message: error instanceof Error ? translateError(error) : "ComfyUI 生成失败" });
  } finally {
    clearInterval(heartbeat);
    res.off("close", abort);
    if (stream && !res.destroyed && !res.writableEnded) res.end();
  }
});
