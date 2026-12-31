import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { geminiAccess, geminiSnapshot } from "@/lib/geminiAccess";

const schema = z.strictObject({
  accountId: z.uuid(),
  label: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
});

export default Router().post("/", geminiAccess, validateFields(schema.shape), async (req, res) => {
  const input = schema.parse(req.body);
  await geminiSnapshot(res, () => u.gemini.updateAccount(input));
});

