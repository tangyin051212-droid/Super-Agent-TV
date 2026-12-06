import { Router } from "express";
import { success } from "@/lib/responseFormat";

// 已移除官方账号与充值促销横幅，首页广告接口直接返回空配置，不再请求外部官方站点。
export default Router().get("/", (_req, res) => {
  res.json(success({
    banner: null,
    banners: [],
    bannerMode: "carousel",
    bannerInterval: 5,
    sidebar: [],
  }));
});
