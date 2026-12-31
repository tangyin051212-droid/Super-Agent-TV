import { Router } from "express";
import u from "@/utils";
import { chatgptAccess, chatgptSnapshot } from "@/lib/chatgptAccess";

export default Router().get("/", chatgptAccess, async (_req, res) => {
  await chatgptSnapshot(res, () => u.chatgpt.loginStatus());
});
