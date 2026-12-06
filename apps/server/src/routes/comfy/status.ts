import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { comfyStatus, listComfyModels, listComfyWorkflows } from "@/utils/comfy";
import { describeComfyRegionModels, getComfyRegionCapabilities } from "@/utils/comfy/generate";

export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  if (req.query.catalog === "region") {
    res.json(success({ regionModels: describeComfyRegionModels(await listComfyWorkflows(controller.signal)) }));
    return;
  }
  const [status, workflows, models] = await Promise.all([
    comfyStatus(controller.signal),
    listComfyWorkflows(controller.signal),
    listComfyModels(controller.signal).catch(() => []),
  ]);
  res.json(success({ ...status, workflows: workflows.map(workflow => ({
    ...workflow, ...getComfyRegionCapabilities(workflow.prompt),
  })), models, regionModels: describeComfyRegionModels(workflows) }));
});
