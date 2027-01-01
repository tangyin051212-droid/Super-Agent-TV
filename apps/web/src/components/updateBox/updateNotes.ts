import { markMessages } from "@super-agent-tv/i18n";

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
    version: "1.0.0.6",
    categories: [
      {
        title: "网页生图修复",
        sections: [{
          notes: [
            { label: "Gemini", text: "平台提示图片已准备就绪时，继续在原会话取图。账号登录失效时会提示处理，不再一直显示排队。" },
            { label: "ChatGPT", text: "等待网页编辑器就绪后再上传参考图。只取本次回复的成图，排除附件和重新压缩的参考图。账号加载失败时给出提示。" },
            { label: "提示词编辑", text: "修复图片节点全选替换提示词后，生成任务仍可能使用旧内容的问题。" },
            { label: "任务恢复", text: "平台回复文字、取图失败或客户端重启时，不再自动重发这两个平台的生图指令。请先核对原任务再决定是否重新生成。" },
          ],
        }],
      },
      {
        title: "桌面更新",
        sections: [{
          notes: [
            { label: "更新提醒", text: "启动时检查 GitHub 新版本。可暂缓到下次启动，或关闭提醒。在设置的「关于」页可重新开启或手动检查。" },
            { label: "Windows 安装", text: "下载中断后可继续。校验完成后可一键重启，在原目录覆盖安装并保留数据。" },
            { label: "预览版提示", text: "当前是 1.0.0.6 预览版，建议在独立目录验证后再覆盖正式版本。" },
          ],
        }],
      },
    ],
  },
  {
    version: "1.0.0.5",
    categories: [{
      title: "账号与生成进度",
      sections: [{
        notes: [
          { label: "账号管理", text: "统一五个平台的账号管理，修复 ChatGPT 登录成功后窗口没有自动关闭的问题。" },
          { label: "生图进度", text: "图片节点可展示 ChatGPT 与 Gemini 的平台回复原文。" },
        ],
      }],
    }],
  },
  {
    version: "1.0.0.4",
    categories: [
      {
        title: "修复",
        sections: [
          {
            notes: [
              { label: "豆包 / Dola 后台生成", text: "生成图片、视频及恢复任务时不再显示浏览器窗口或任务栏图标，手动登录与验证保持原样。" },
              { label: "Windows 更新", text: "请从最新发布页下载对应版本的 EXE 安装包手动升级，历史版本安装包也保留在同一页面。" },
            ],
          },
        ],
      },
    ],
  },
  {
    version: "1.0.0.3",
    categories: [
      {
        title: "新增",
        sections: [
          {
            title: "豆包 / Dola 智能额度调度与自动换号",
            notes: [
              { label: "账号额度", text: "图片和视频额度独立管理，账号列表显示剩余点数。" },
              { label: "额度提醒", text: "可用额度耗尽时，画布会提示账号状态变化。" },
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
  return [];
}

/** 兼容旧引用：默认导出最新两个版本的合并分类。 */
export const updateSteps: ReleaseCategory[] = versionReleases[0]?.categories ?? [];
