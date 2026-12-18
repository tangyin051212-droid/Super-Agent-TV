import { Router } from "express";
import { createReadStream } from "node:fs";
import u from "@/utils";
import { comfyOutputPath } from "@/utils/comfy";
import { lstat } from "@super-agent-tv/file";

// ComfyUI 输出文件桥接：画布节点拿到 /api/comfy/output?name=... 的浏览地址。
export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const name = typeof req.query.name === "string" ? req.query.name : "";
  const path = comfyOutputPath(name);
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile()) return res.status(404).end("Not Found");
  res.set("Cache-Control", "no-store");
  if ((req.query.download as string | undefined) === "1") res.set("Content-Disposition", `attachment; filename="${encodeURIComponent(name.split("/").at(-1) || "output")}"`);
  if (name.toLowerCase().endsWith(".png")) res.type("image/png");
  else if (name.toLowerCase().endsWith(".jpg") || name.toLowerCase().endsWith(".jpeg")) res.type("image/jpeg");
  else if (name.toLowerCase().endsWith(".webp")) res.type("image/webp");
  else if (name.toLowerCase().endsWith(".mp4")) res.type("video/mp4");
  else if (name.toLowerCase().endsWith(".webm")) res.type("video/webm");
  else if (name.toLowerCase().endsWith(".wav")) res.type("audio/wav");
  else res.type("application/octet-stream");
  createReadStream(path).pipe(res);
});
