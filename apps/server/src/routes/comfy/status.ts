import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { comfyStatus, listComfyModels, listComfyWorkflows } from "@/utils/comfy";
import { describeComfyRegionModels, getComfyRegionCapabilities } from "@/utils/comfy/generate";
import { applyModelSelection } from "@/utils/media/modelSelection";

export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const includeHidden = req.query.includeHidden === "1" || req.query.includeHidden === "true";
  if (req.query.catalog === "region") {
    const regionModels = applyModelSelection("image", describeComfyRegionModels(await listComfyWorkflows(controller.signal)), { includeHidden });
    res.json(success({ regionModels }));
    return;
  }
  const [status, workflows, models] = await Promise.all([
    comfyStatus(controller.signal),
    listComfyWorkflows(controller.signal),
    listComfyModels(controller.signal).catch(() => []),
  ]);
  const regionModels = applyModelSelection("image", describeComfyRegionModels(workflows), { includeHidden });
  res.json(success({ ...status, workflows: workflows.map(workflow => ({
    ...workflow, ...getComfyRegionCapabilities(workflow.prompt),
  })), models, regionModels }));
});
