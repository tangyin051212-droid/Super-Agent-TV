import { Router } from "express";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { installTtsRuntime, getTtsInstallProgress } from "@/utils/localModel/audio/ttsInstall";

// ACT: 下载请求立即返回，安装后台进行；前端通过 /api/tts/status 轮询进度。
// 这里返回当前进度快照，让前端能立即看到「已开始」而非盲目等待。
export default Router().post("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  // 不 await 安装结果（3.4 GB 模型可能耗时数小时），但记录失败以便轮询可见。
  installTtsRuntime().catch(error => console.error("本地语音模型安装失败：", error));
  res.json(success({ started: true, progress: getTtsInstallProgress() }));
});
