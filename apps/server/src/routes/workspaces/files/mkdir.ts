import { mkdir } from "@super-agent-tv/file";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();

export default router.post("/", validateFields({ directory: z.string().min(1).max(4096), path: z.string().max(4096) }), async (req, res) => {
  const { directory, path } = await u.workspaceFile.resolveWorkspaceFile(req, req.body.directory, req.body.path);
  u.workspaceFile.protectWorkspaceRoot(directory, path);
  // ACT: 不加业务锁。mkdir 幂等且不覆盖已有数据，底层 @super-agent-tv/file 的 mkdir 已按路径做 FIFO 排队；
  // 业务锁按父子重叠立即失败，会让并发创建 assets 与 assets/<id>（例如一次新增多个文本节点）互相打断。
  await mkdir(path);
  res.json(success());
});
