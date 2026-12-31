import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { geminiAccess, geminiSnapshot } from "@/lib/geminiAccess";

const schema = z.strictObject({ accountId: z.uuid(), force: z.boolean().optional() });

export default Router().post("/", geminiAccess, validateFields(schema.shape), async (req, res) => {
  const input = schema.parse(req.body);
  await geminiSnapshot(res, () => u.gemini.refreshQuota(input.accountId, input.force === true));
});
