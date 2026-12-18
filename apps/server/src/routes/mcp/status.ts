import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";

export default Router().get("/", (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store").json(success({
    ...u.mcpRuntime.getClientRuntime(req),
    connections: u.mcpControl.listConnections(),
  }));
});
