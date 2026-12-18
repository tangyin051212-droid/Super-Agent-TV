import { Router } from "express";
import { z } from "zod";
import { errorHints } from "@super-agent-tv/i18n/errors";
import { error, success } from "@/lib/responseFormat";
import u from "@/utils";
import { reportTransport, submitReport } from "@/utils/feedback";

const reportSchema = z.strictObject({
  log: z.strictObject({
    time: z.iso.datetime(), version: z.string().regex(/^\d{1,5}(?:\.\d{1,5}){2,3}$/),
    client: z.enum(["desktop", "mobile", "web"]), page: z.enum(["home", "workspace", "canvas", "hello", "other"]),
    source: z.enum(["startup", "runtime", "node", "notice", "inline"]),
    kind: z.string().refine(value => Object.hasOwn(errorHints, value)),
  }),
  screenshot: z.string().max(180000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/).nullable(),
});

let nextReportAt = 0;
export default Router().post("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  if (!u.multiTenant.canSetup(req)) return res.status(403).json(error("仅允许本机提交反馈", null, 403));
  const parsed = reportSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(error("反馈内容无效"));
  const { log, screenshot } = parsed.data;
  const png = screenshot ? Buffer.from(screenshot.slice("data:image/png;base64,".length), "base64") : null;
  if (png && (png.length < 45 || png.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452"
    || png.readUInt32BE(16) > 832 || png.readUInt32BE(20) > 352 || png.toString("hex", png.length - 12) !== "0000000049454e44ae426082")) {
    return res.status(400).json(error("截图无效"));
  }
  const transport = reportTransport();
  if (!transport) return res.status(503).json(error("尚未配置反馈服务", null, 503));
  if (req.get("x-report-confirmed") !== transport) return res.status(409).json(error("请重新确认提交方式", null, 409));
  if (Date.now() < nextReportAt) return res.status(429).json(error("请稍后再提交", null, 429));
  nextReportAt = Date.now() + 30000;
  try {
    await submitReport(JSON.stringify(log, null, 2), png);
    res.json(success());
  } catch {
    res.status(502).json(error("未能确认提交结果", null, 502));
  }
});
