import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { chatgptAccess, chatgptSnapshot } from "@/lib/chatgptAccess";

const schema = z.strictObject({
  accountId: z.uuid(),
  label: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  proxy: z.string().trim().max(512).nullable().optional(),
});

export default Router().post("/", chatgptAccess, validateFields(schema.shape), async (req, res) => {
  const input = schema.parse(req.body);
  await chatgptSnapshot(res, () => u.chatgpt.updateAccount(input));
});
