import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { deleteTtsVoice, updateTtsVoice } from "@/utils/localModel/audio/tts";

function voiceId(value: unknown) {
  const id = Array.isArray(value) ? value[0] : value;
  if (typeof id !== "string" || !id.trim() || id.length > 64) throw Object.assign(new Error("音色 ID 无效"), { status: 400 });
  return id;
}

const router = Router();

router.delete("/:id", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const id = voiceId(req.params.id);
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  await deleteTtsVoice(id, controller.signal);
  res.json(success({ deleted: id }));
});

export default router.patch("/:id", validateFields({
  description: z.string().max(4096).nullable().optional(),
  metadata: z.record(z.string().max(64), z.string().max(1024).nullable()).optional(),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const id = voiceId(req.params.id);
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const voice = await updateTtsVoice(id, req.body, controller.signal);
  res.json(success(voice));
});
