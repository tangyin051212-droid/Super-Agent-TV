import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { chatgptAccess, chatgptSnapshot } from "@/lib/chatgptAccess";

const schema = z.strictObject({
  cookie: z.string().trim().min(10).max(200000),
  label: z.string().trim().min(1).max(80).optional(),
  proxy: z.string().trim().max(512).optional(),
  accountId: z.uuid().optional(),
});

export default Router().post("/", chatgptAccess, validateFields(schema.shape), async (req, res) => {
  const input = schema.parse(req.body);
  await chatgptSnapshot(res, () => u.chatgpt.addByCookie(input));
});
