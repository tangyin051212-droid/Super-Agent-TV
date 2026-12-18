import { dirname } from "node:path";
import { Router } from "express";
import { mkdir } from "@super-agent-tv/file";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { speakTts, writeTtsWav } from "@/utils/localModel/audio/tts";
import { resolveWorkspace } from "@/utils/workspace";
import { resolveWorkspaceFile, resolveWorkspacePath } from "@/utils/workspace/files";

const sampling = {
  cfgScale: z.number().min(0).max(10).optional(),
  seed: z.int().min(0).max(2147483647).optional(),
  temperature: z.number().min(0).max(5).optional(),
  topK: z.int().min(0).max(10000).optional(),
  topP: z.number().min(0).max(1).optional(),
  repetitionPenalty: z.number().min(0).max(5).optional(),
  splitChars: z.int().min(0).max(100000).optional(),
  maxNewTokens: z.int().min(0).max(100000).optional(),
};

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  output: z.string().min(1).max(4096),
  text: z.string().trim().min(1).max(200000),
  instruction: z.string().max(4096).optional(),
  voiceId: z.string().min(1).max(64).optional(),
  reference: z.string().min(1).max(4096).optional(),
  mimeType: z.string().regex(/^audio\/[a-zA-Z0-9.+-]+$/).optional(),
  refText: z.string().max(20000).optional(),
  ...sampling,
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, output, text, instruction, voiceId, reference, mimeType, refText } = req.body;
  if (reference && !mimeType) throw Object.assign(new Error("参考音频缺少 mimeType"), { status: 400 });
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const referenceFile = reference ? await resolveWorkspaceFile(req, directory, reference) : undefined;
  const workspaceRoot = await resolveWorkspace(req, directory);
  const target = await resolveWorkspacePath(workspaceRoot, output, true);
  const result = await speakTts({
    text, instruction, voiceId, refText,
    reference: referenceFile && mimeType ? { path: referenceFile.path, mimeType } : undefined,
    cfgScale: req.body.cfgScale, seed: req.body.seed, temperature: req.body.temperature,
    topK: req.body.topK, topP: req.body.topP, repetitionPenalty: req.body.repetitionPenalty,
    splitChars: req.body.splitChars, maxNewTokens: req.body.maxNewTokens,
  }, controller.signal);
  controller.signal.throwIfAborted();
  await mkdir(dirname(target.path), { recursive: true });
  const written = await writeTtsWav(target.path, result);
  res.json(success({ path: output, mimeType: "audio/wav", mediaType: "audio", duration: written.duration, sampleRate: written.sampleRate }));
});
