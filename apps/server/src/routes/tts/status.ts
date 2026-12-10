import { Router } from "express";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { ttsStatus } from "@/utils/localModel/audio/tts";
import { ttsRuntimeStatus } from "@/utils/localModel/audio/ttsInstall";

// 语音服务状态与配置：模型与可执行文件均位于项目数据目录内，这里只暴露可配置项、健康状态与安装进度。
export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  res.json(success({ ...await ttsStatus(), runtime: ttsRuntimeStatus() }));
});
