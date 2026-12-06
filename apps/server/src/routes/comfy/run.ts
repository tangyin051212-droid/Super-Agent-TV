import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { runComfyWorkflow } from "@/utils/comfy";

export default Router().post("/", validateFields({
  workflowId: z.string().min(1).max(512),
  prompt: z.record(z.string(), z.object({
    class_type: z.string().min(1),
    inputs: z.record(z.string(), z.json()),
  })),
  outputPrefix: z.string().max(256).optional(),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const result = await runComfyWorkflow(req.body, controller.signal);
  res.json(success(result));
});
