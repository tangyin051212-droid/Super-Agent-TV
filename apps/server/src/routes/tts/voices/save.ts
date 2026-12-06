import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { saveTtsVoice } from "@/utils/localModel/audio/tts";
import { resolveWorkspaceFile } from "@/utils/workspace/files";

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "音色名称只能使用字母、数字、短横线和下划线"),
  reference: z.string().min(1).max(4096),
  mimeType: z.string().regex(/^audio\/[a-zA-Z0-9.+-]+$/),
  refText: z.string().trim().min(1).max(20000),
  description: z.string().max(4096).optional(),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, name, reference, mimeType, refText, description } = req.body;
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const file = await resolveWorkspaceFile(req, directory, reference);
  const voice = await saveTtsVoice({ name, reference: { path: file.path, mimeType }, refText, description }, controller.signal);
  res.json(success(voice));
});
