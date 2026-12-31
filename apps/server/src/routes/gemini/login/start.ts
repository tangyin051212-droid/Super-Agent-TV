import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { geminiAccess, geminiSnapshot } from "@/lib/geminiAccess";

const schema = z.strictObject({ accountId: z.uuid().optional(), label: z.string().trim().min(1).max(80).optional(), openOnly: z.boolean().optional(), cookie: z.string().trim().min(1).max(200_000).optional(), forceNew: z.boolean().optional() });

export default Router().post("/", geminiAccess, validateFields(schema.shape), async (req, res) => {
  const input = schema.parse(req.body);
  await geminiSnapshot(res, () => u.gemini.startLogin(input));
});
