import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { isTtsModelMissing, listTtsVoices } from "@/utils/localModel/audio/tts";

export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    const voices = await listTtsVoices(controller.signal);
    res.json({ ...success(voices), modelInstalled: true, missingFiles: [] });
  } catch (error) {
    // ACT: 未安装模型时返回空列表 + 标记，让节点可以正常创建并提示下载，而不是整体报错。
    if (isTtsModelMissing(error)) {
      res.json({ ...success([]), modelInstalled: false, missingFiles: (error as { missing?: string[] }).missing ?? [] });
      return;
    }
    throw error;
  }
});
