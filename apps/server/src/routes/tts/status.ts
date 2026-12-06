import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { ttsStatus } from "@/utils/localModel/audio/tts";

// 语音服务状态与配置：模型与二进制留在 D:\AI\tts，这里只暴露可配置项和健康状态。
export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  res.json(success(await ttsStatus()));
});
