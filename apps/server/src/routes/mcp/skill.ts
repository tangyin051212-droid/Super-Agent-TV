import { Router } from "express";
import u from "@/utils";
import { operatorSkill } from "@/utils/mcp/operatorSkill";

export default Router().get("/", (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set({ "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": 'attachment; filename="SKILL.md"', "Cache-Control": "no-store" }).send(operatorSkill);
});
