import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { error } from "@/lib/responseFormat";
import { chatgptAccess, chatgptSnapshot } from "@/lib/chatgptAccess";

const imageSchema = z.union([
  z.object({ type: z.literal("url"), url: z.string().url(), mimeType: z.string().optional() }),
  z.object({ type: z.literal("base64"), data: z.string().min(1), mimeType: z.string().startsWith("image/") }),
  z.string().min(1),
]);

export default Router().post("/", chatgptAccess, validateFields({
  id: z.uuid().optional(),
  prompt: z.string().min(1).max(10000),
  ratio: z.string().max(20).optional(),
  image: imageSchema.optional(),
  images: z.array(imageSchema).max(10).optional(),
}), async (req, res) => {
  const values = [...(req.body.images ?? []), ...(req.body.image ? [req.body.image] : [])] as Array<z.infer<typeof imageSchema>>;
  if (values.length > 10) {
    res.status(400).json(error("ChatGPT 最多支持 10 张参考图", null, 400));
    return;
  }
  const images = values.map(value => {
    if (typeof value !== "string") return value;
    const match = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i.exec(value);
    if (match) return { type: "base64" as const, mimeType: match[1]!, data: match[2]! };
    return { type: "url" as const, url: value };
  });
  await chatgptSnapshot(res, () => u.chatgpt.generate(req.body.id, req.body.prompt, images.length ? images : undefined, req.body.ratio));
});
