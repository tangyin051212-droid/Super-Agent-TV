import { dirname } from "node:path";
import { Router } from "express";
import { mkdir } from "@super-agent-tv/file";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { convertTtsVoice, writeTtsWav } from "@/utils/localModel/audio/tts";
import { resolveWorkspace } from "@/utils/workspace";
import { resolveWorkspaceFile, resolveWorkspacePath } from "@/utils/workspace/files";

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  source: z.string().min(1).max(4096),
  sourceMimeType: z.string().regex(/^audio\/[a-zA-Z0-9.+-]+$/),
  output: z.string().min(1).max(4096),
  voiceId: z.string().min(1).max(64).optional(),
  reference: z.string().min(1).max(4096).optional(),
  refMimeType: z.string().regex(/^audio\/[a-zA-Z0-9.+-]+$/).optional(),
  refText: z.string().max(20000).optional(),
  text: z.string().max(200000).optional(),
  temperature: z.number().min(0).max(5).optional(),
  topK: z.int().min(0).max(10000).optional(),
  cfgScale: z.number().min(0).max(10).optional(),
  keepAcoustic: z.int().min(0).max(15).optional(),
  seed: z.int().min(0).max(2147483647).optional(),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, source, sourceMimeType, output, voiceId, reference, refMimeType, refText } = req.body;
  if (reference && !refMimeType) throw Object.assign(new Error("目标音色参考音频缺少 mimeType"), { status: 400 });
  if (!voiceId && !reference) throw Object.assign(new Error("请选择已保存音色或提供目标音色参考音频"), { status: 400 });
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const sourceFile = await resolveWorkspaceFile(req, directory, source);
  const referenceFile = reference ? await resolveWorkspaceFile(req, directory, reference) : undefined;
  const workspaceRoot = await resolveWorkspace(req, directory);
  const target = await resolveWorkspacePath(workspaceRoot, output, true);
  const result = await convertTtsVoice({
    source: { path: sourceFile.path, mimeType: sourceMimeType },
    voiceId,
    reference: referenceFile && refMimeType ? { path: referenceFile.path, mimeType: refMimeType } : undefined,
    refText, text: req.body.text, temperature: req.body.temperature, topK: req.body.topK,
    cfgScale: req.body.cfgScale, keepAcoustic: req.body.keepAcoustic, seed: req.body.seed,
  }, controller.signal);
  controller.signal.throwIfAborted();
  await mkdir(dirname(target.path), { recursive: true });
  const written = await writeTtsWav(target.path, result);
  res.json(success({ path: output, mimeType: "audio/wav", mediaType: "audio", duration: written.duration, sampleRate: written.sampleRate }));
});
