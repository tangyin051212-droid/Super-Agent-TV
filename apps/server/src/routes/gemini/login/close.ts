import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { geminiAccess, geminiSnapshot } from "@/lib/geminiAccess";

const schema = z.strictObject({ accountId: z.uuid().optional() });

export default Router().post("/", geminiAccess, validateFields(schema.shape), async (req, res) => {
  const input = schema.parse(req.body);
  await geminiSnapshot(res, () => u.gemini.closeLogin(input.accountId));
});
