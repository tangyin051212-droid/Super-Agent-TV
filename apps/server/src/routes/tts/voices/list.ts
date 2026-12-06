import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { listTtsVoices } from "@/utils/localModel/audio/tts";

export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const voices = await listTtsVoices(controller.signal);
  res.json(success(voices));
});
