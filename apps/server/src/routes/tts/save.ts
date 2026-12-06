import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { saveSettingsPatch } from "@/utils/tts/settings";

export default Router().put("/", validateFields({
  baseUrl: z.string().trim().min(1).max(2048).optional(),
  serverPath: z.string().trim().min(1).max(4096).optional(),
  modelPath: z.string().trim().min(1).max(4096).optional(),
  voicesDir: z.string().trim().min(1).max(4096).optional(),
  autoStart: z.boolean().optional(),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const settings = await saveSettingsPatch(req.body);
  res.json(success(settings));
});
