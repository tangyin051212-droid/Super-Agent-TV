import { markMessages } from "@toonflow/i18n";

export type ReleaseNote = {
  label: string;
  text: string;
  preview?: "imageSequence" | "commands" | "costReminder" | "canvasAsset" | "sceneComposer" | "viewfinder" | "assetSearch" | "layouts" | "canvasSelection";
};

export type ReleaseCategory = {
  title: string;
  sections: { title?: string; notes: ReleaseNote[]; showMediaCatalog?: boolean }[];
};

export type VersionRelease = {
  version: string;
  categories: ReleaseCategory[];
};

/**
 * 按版本号倒序排列的更新日志。
 * 更新通知弹窗仅展示「当前版本」与「上一版本」两条记录。
 */
export const versionReleases = markMessages<VersionRelease[]>([
  {
    version: "1.0.0.3",
    categories: [
      {
        title: "新增",
        sections: [
          {
            title: "豆包 / Dola 智能额度调度与自动换号",
            notes: [
              { label: "双池 A/B/C 三级调度", text: "图片池与视频池独立分级，免费模型按「免费号 A → 免费号 B → 付费号 A → 付费号 B」派单，优先保护付费套餐额度；C 级当日排除，次日北京时间 00:00 自动重置回 A 级。" },
              { label: "自动识别订阅档位与余额", text: "登录、导入 Cookie 与点击「重新校验」时自动识别豆包套餐档位与官方剩余点数；移除手动 VIP 开关，账号列表直接展示订阅标签与双池状态。" },
              { label: "额度耗尽与失败自动换号", text: "生成遇额度耗尽强制降为 C 级，或遇人机验证/登录失效/平台异常时，画布弹出提醒并自动切换其他可用账号继续任务。" },
              { label: "模型目录与额度点估价同步", text: "按豆包与 Dola 真实能力同步 14 个生图/生视频模型（含 4–30 秒、720p/1080p 与 21:9 比例），画布直接展示「消耗 X 额度点」。" },
            ],
          },
        ],
      },
      {
        title: "修复",
        sections: [
          {
            title: "音频生成与防崩溃",
            notes: [
              { label: "创建节点不闪退", text: "添加「音频生成」节点时不再强制启动本地语音模型，仅在点击生成时按需加载；未安装模型时直接提示并支持一键下载到项目内。" },
              { label: "进程异常兜底与启动自愈", text: "补齐全局未捕获异常兜底与启动自愈，启动时自动清理已退出宿主进程遗留的豆包浏览器进程与 profile 目录，避免重装后仍无法生成视频。" },
              { label: "Edge 启动兼容", text: "豆包浏览器启动增加防启动增强参数与 CDP 端口接管探测，减少 exitCode=0 误报。" },
            ],
          },
          {
            title: "客户端更新",
            notes: [
              { label: "自动重启更新", text: "修复 Windows 更新助手仅校验三段版本号导致四段版本（如 1.0.0.2 / 1.0.0.3）点击「重启更新」后更新失败的问题。" },
            ],
          },
        ],
      },
      {
        title: "优化",
        sections: [
          {
            title: "界面与通知",
            notes: [
              { label: "检查更新按钮", text: "「设置 → 关于」中的「检查更新」按钮默认改为高亮状态，更醒目易辨识。" },
              { label: "更新说明弹窗", text: "更新后自动弹出的更新说明仅展示当前版本与上一版本的更新内容，不再堆叠历史版本。" },
            ],
          },
        ],
      },
    ],
  },
  {
    version: "1.0.0.2",
    categories: [
      {
        title: "修复",
        sections: [
          {
            title: "豆包 / Dola 视频生成",
            notes: [
              { label: "长等待不误报失败", text: "豆包已接单并提示「预计等待 N 分钟」时，在豆包未明确返回失败提示之前持续等待，不再误报生成失败。" },
              { label: "超时不再等于失败", text: "等待时长至少 45 分钟（上限 90 分钟）并按预计等待时间自动延长；超时提示「仍在生成中，任务未失败」，不标记账号异常也不重复提交。" },
              { label: "流解析重试", text: "解析视频流失败改为限频重试并继续等待；移除提交后 90 秒无响应即判失败的假死保护。" },
            ],
          },
        ],
      },
      {
        title: "优化",
        sections: [
          {
            title: "豆包 / Dola",
            notes: [
              { label: "预计等待时间解析", text: "支持解析「预计等待 20 分钟」「5-10 分钟」「1 小时」及英文 ETA，并据此动态延长等待。" },
              { label: "结果作用域收紧", text: "网络捕获与页面视频均限定在本次提交之后，避免误采历史视频。" },
            ],
          },
        ],
      },
    ],
  },
  {
    version: "1.0.0.1",
    categories: [
      {
        title: "修复与新增",
        sections: [
          {
            title: "豆包 / Muse / 设置",
            notes: [
              { label: "豆包多图上传与发送确认", text: "新增 TOS 上传看门狗自动避开故障节点，增加上传完成硬门禁与真实发送信号确认，修复参数面板滑块换算。" },
              { label: "打开账号会话", text: "豆包与 Muse 均支持「打开账号会话」，注入 Cookie 并每 8 秒自动同步最新会话；Muse 取回图片改用原始分辨率。" },
              { label: "插件管理与模型选择管理", text: "移除多租户能力；「插件市场」更名为「插件管理」；新增「模型选择管理」支持控制各模型显示隐藏与排序。" },
              { label: "SeedVR2 3B 图片放大", text: "修复图片放大倍率未按所选 1x / 2x / 3x / 4x 生效的问题。" },
            ],
          },
        ],
      },
    ],
  },
]);

/** 仅返回「当前版本」与「上一版本」的更新记录（最多 2 条）。 */
export function getRecentVersionReleases(currentVersion: string): VersionRelease[] {
  const normalized = currentVersion.trim().replace(/^v/i, "");
  const index = versionReleases.findIndex(item => item.version === normalized);
  if (index >= 0) return versionReleases.slice(index, index + 2);
  return versionReleases.slice(0, 2);
}

/** 兼容旧引用：默认导出最新两个版本的合并分类。 */
export const updateSteps: ReleaseCategory[] = versionReleases[0]?.categories ?? [];
