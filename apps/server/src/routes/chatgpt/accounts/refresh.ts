import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { chatgptAccess, chatgptSnapshot } from "@/lib/chatgptAccess";

const schema = z.strictObject({ accountId: z.uuid() });

export default Router().post("/", chatgptAccess, validateFields(schema.shape), async (req, res) => {
  const input = schema.parse(req.body);
  await chatgptSnapshot(res, () => u.chatgpt.inspectLogin(input.accountId, { visible: false }));
});
