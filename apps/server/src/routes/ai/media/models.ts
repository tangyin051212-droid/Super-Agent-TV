import { Router } from "express";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

export default Router().get("/", async (req, res) => {
  const includeHidden = req.query.includeHidden === "1" || req.query.includeHidden === "true";
  res.json(success(await u.mediaGeneration.listMediaModels({ includeHidden })));
});
