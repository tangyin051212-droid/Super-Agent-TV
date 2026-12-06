import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { getComfySettings } from "@/utils/comfy";

export default Router().put("/", validateFields({
  baseUrl: z.string().trim().min(1).max(2048).optional(),
  root: z.string().trim().min(1).max(4096).optional(),
  workflowsDir: z.string().trim().min(1).max(4096).optional(),
  outputDir: z.string().trim().min(1).max(4096).optional(),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const settings = { ...getComfySettings(), ...req.body };
  u.conf.set("settings", { ...u.conf.get("settings", {}), comfy: settings });
  res.json(success(settings));
});
