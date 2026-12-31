import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { chatgptAccess, chatgptSnapshot } from "@/lib/chatgptAccess";

const schema = z.strictObject({
  accountId: z.uuid(),
  force: z.boolean().optional(),
});

export default Router().post("/", chatgptAccess, validateFields(schema.shape), async (req, res) => {
  const input = schema.parse(req.body);
  await chatgptSnapshot(res, () => u.chatgpt.refreshQuota(input.accountId, input.force !== false, true));
});
