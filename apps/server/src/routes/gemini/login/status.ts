import { Router } from "express";
import u from "@/utils";
import { geminiAccess, geminiSnapshot } from "@/lib/geminiAccess";

export default Router().get("/", geminiAccess, async (_req, res) => {
  await geminiSnapshot(res, () => u.gemini.loginStatus());
});
