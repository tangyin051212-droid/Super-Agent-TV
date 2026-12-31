<div align="center">

<a href="https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest">
  <img src="./docs/images/heroMotion.webp" alt="Super-Agent-TV · AI 影视导演工作台动效主视觉" width="100%" />
</a>

<br /><br />

<p align="center">
  <a href="https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest">
    <img src="https://img.shields.io/badge/Windows_%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85%E5%8C%85-v1.0.0.3_%E7%AB%8B%E5%8D%B3%E4%B8%8B%E8%BD%BD-da7756?style=for-the-badge&logo=windows&logoColor=white" alt="下载 Windows 安装包" />
  </a>
  &nbsp;
  <a href="https://github.com/tangyin051212-droid/Super-Agent-TV/releases">
    <img src="https://img.shields.io/github/v/release/tangyin051212-droid/Super-Agent-TV?style=for-the-badge&color=0ea5e9&label=Release" alt="Latest Release" />
  </a>
  &nbsp;
  <a href="https://github.com/tangyin051212-droid/Super-Agent-TV/stargazers">
    <img src="https://img.shields.io/github/stars/tangyin051212-droid/Super-Agent-TV?style=for-the-badge&logo=github&color=1e293b" alt="Stars" />
  </a>
  &nbsp;
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-10b981.svg?style=for-the-badge" alt="MIT License" />
  </a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Bun-1.4.5-14151A?style=flat-square&logo=bun&logoColor=white" alt="Bun 1.4.5" />
  <img src="https://img.shields.io/badge/Vue-3-42B883?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3" />
  <img src="https://img.shields.io/badge/Electrobun-Desktop-8257E5?style=flat-square" alt="Electrobun" />
  <img src="https://img.shields.io/badge/MCP-Streamable_HTTP_%7C_stdio-9333ea?style=flat-square" alt="MCP Protocol" />
  <img src="https://img.shields.io/badge/%E9%BB%98%E8%AE%A4%E5%A4%96%E8%A7%82-%E6%9A%96%E6%9A%96%E7%9A%84%E5%BE%88%E8%B4%B4%E5%BF%83-da7756?style=flat-square" alt="暖暖的很贴心主题" />
</p>

<p align="center">
  <a href="#-核心能力一览">核心能力</a> ·
  <a href="#-自由画布节点free-canvas">自由画布</a> ·
  <a href="#-豆包dola--muse-原生工作台">豆包/Dola & Muse</a> ·
  <a href="#-comfyui-本地工作流与专用增强节点">ComfyUI</a> ·
  <a href="#-mcp--agent-skill">MCP & Skill</a> ·
  <a href="#-下载与部署">下载安装</a> ·
  <a href="#-加入交流群">交流群</a> ·
  <a href="#-开源参考与致谢">开源致谢</a>
</p>

</div>

---

## ⚡ 核心能力一览

<div align="center">
  <img src="./docs/images/featureReel.webp" alt="Super-Agent-TV 核心功能动效预览" width="100%" />
</div>

<br />

<div align="center">
  <img src="./docs/images/architectureMotion.svg" alt="Super-Agent-TV 全链路动态节点架构图" width="100%" />
</div>

---

## 🎨 自由画布节点（Free Canvas）

内置可视化交互式构图编辑器，作为标准节点直接嵌入无限画布工作流，输出成图可直接连线给图生视频、超分修复或配音节点：

<div align="center">
  <img src="./docs/images/screenshots/freeCanvas.png" alt="Super-Agent-TV 自由画布 · 编辑器实机截图" width="98%" />
  <br />
  <sub>▲ <b>自由画布 · 编辑器</b>实机画面：暖纸陶土主题下加载分镜底图，使用选框工具拖出「选区 1（角色主体）」与「选区 2（环境光影）」，分别编写局部提示词并直连本地 ComfyUI 模型出图。</sub>
</div>

| 功能模块 | 具体能力 |
| --- | --- |
| 📐 **多选区坐标框控** | 连续拖出 `选区 1`、`选区 2`……每个区域独立填写局部提示词，支持精确坐标微调与「角色框」锁定。 |
| 🧩 **底图与多图参考拼板** | 支持上传底图或接入画布上多个图片节点，将角色、服装、场景素材自由摆入目标位置后统一融合生成。 |
| 🖌️ **画笔涂鸦 & 文字图层** | 内置软/硬边画笔、橡皮擦、选区像素填充/擦除、可调字号/字体/间距的文字框以及多图层管理。 |
| 🔀 **多生图引擎一键切换** | 右侧直接切换 **ComfyUI 本地模型**（Qwen Image 2.1 改图 / MOSS-Image 布局 / **MJ 风格 Krea2 双采**）、**豆包（Dola）**、**Muse** 或云端模型。 |
| 🔗 **工作流原生串联** | 作为画布节点运行，生成结果自动保存至项目资产目录，并可无缝连向下游视频生成或高清放大节点。 |

---

## 🫘 豆包（Dola）& ✨ Muse 原生工作台

> [!IMPORTANT]
> **实现原理与账号安全说明**
>
> **豆包、Dola 与 Muse** 使用本机浏览器打开平台官网，输入提示词、上传参考素材并取回生成结果。
>
> - 在「设置 → 豆包 / Dola 账号」添加或重新登录。请在独立的系统 Chrome 或 Edge 中完成登录。Windows 版会等待官网个人入口稳定出现，自动关闭本次登录窗口，然后在后台恢复会话并识别账号。核验通过后才保存关联。超时或取消会保留原账号。
> - Google 授权、人工验证、多个窗口或标签页都会暂停自动关窗。若系统没有提供识别所需的控件，进入个人主页后可手动关闭本次登录窗口。通过「打开页面」查看的官网始终由你关闭。
> - 浏览器在各账号独立的本地目录中保存 Cookie。请勿分享会话目录。日常生成在后台进行，点击「打开页面」可在系统浏览器中检查账号，关闭后自动重新识别。
> - 「已登录」表示能打开个人主页。遇到平台拒绝或要求验证，请到官网查看原对话。已点击发送的任务不会自动换账号重发，避免重复消耗额度。
> - 平台返回 `710022002` 或 `710022004` 时，项目会保留错误码并暂停该账号的新任务。若官网已退出登录，请重新登录。若仍能进入主页，请在账号列表点「打开页面」核对官网提示，完成后关闭窗口。会话核实通过后才恢复分配。只点「重新识别」不会解除这类暂停。
> - Dola 的 Google 登录在单独的系统浏览器窗口完成，请等页面返回 Dola 后再关闭。Google 可能限制嵌入式或由软件控制的浏览器，详见[使用支持的浏览器登录](https://support.google.com/accounts/answer/7675428?hl=zh-Hans)。
> - 💡 *请遵守各平台官方使用条款，合理控制并发频率与合规内容。*

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🫘 豆包 / Dola（内置开箱即用）</h3>
      <ul>
        <li>支持 <strong>Seedream 系列生图</strong> 与 <strong>图生视频</strong> 全流程，兼容多参考图与画幅比例同步。</li>
        <li>同时兼容国内 <code>doubao.com</code> 与国际版 <code>dola.com</code> 账号。</li>
        <li>点击「全部重新识别」逐个检查已关联账号。豆包会读取官网提供的昵称、头像、脱敏手机号、套餐、额度及模型菜单，无法读取的项目保留为未知或标明读取时间。</li>
        <li>按账号状态、模型权限、历史消耗与权重分配任务。跳过当天已标为升级或禁用的模型，上传前重新核对。额度用完后当天暂停该账号，次日重新核实可用次数或余额。全部耗尽时提示「目前暂无可用额度」。</li>
        <li>页面加载失败时可点「重新识别」，上次识别余额不代表当前可用。官网明确要求登录或验证时，请使用对应账号的「重新登录」或「打开页面」。Dola 的 Google 授权需要在系统浏览器中由本人完成。</li>
        <li>使用官网允许的下载入口，按画布设置归档本地资产。需要确认费用、订阅或授权时，请先在官网自行核实。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>✨ Muse（内置开箱即用）</h3>
      <ul>
        <li>原生接入 Muse 图像生成工作台，支持画布节点与自由画布直接调用。</li>
        <li>在「设置 → Muse 账号」管理登录账号、查询词元额度与调整代理设置。平台未提供的数值显示为未知。</li>
        <li>本地目录完全隔离存储，不经过任何外部中转服务器。</li>
      </ul>
    </td>
  </tr>
</table>

豆包每日赠送次数在次日重置，项目按北京时间记录当天耗尽状态。付费账号优先使用赠送次数，再使用套餐额度，套餐按各自的订阅周期更新。页面可能延迟入账。账号列表将官网账单和生成前后余额变化分开展示。分配时会优先参考同一模型、比例、分辨率、时长和参考素材数量等参数下的实际记录，参数缺失的账单只作展示。最终扣费以账号的「订阅与额度管理」页面、[豆包额度说明](https://lf9-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/grace_legal/doubao_member_copywrite_for_ai.html)和[付费服务协议](https://www.doubao.com/legal/ey01)为准。

---

## ⚙️ ComfyUI 本地工作流与专用增强节点

在设置中填入本地 ComfyUI 服务地址（默认 `http://127.0.0.1:8188`），自动扫描并映射为画布中的标准模型与独立专用节点：

| 类别 | 内置适配模型 / 独立节点 | 核心特性 |
| --- | --- | --- |
| 🖼️ **本地生图与布局改图** | `Qwen Image 2.1` · `MOSS-Image` · `Ming Image 0.2` | 支持画幅比例、分辨率档位、多图参考、自由画布多选区坐标及 **MJ 风格（Krea2 双采）** 开关。 |
| 🪄 **透明底 RGBA 直出** | `Ming Image 0.2 · 透明底（RGBA）` | 直接产出带 Alpha 透明通道的角色、道具与贴纸素材，无缝用于自由画布拼板。 |
| 🎞️ **本地多模态视频** | `MiniMax H3`（文生 / 图生 / 参考生视频） | 支持百万像素分辨率档位（`0.1MP – 1MP`）、`4–15 秒` 时长与首尾帧/多参考输入。 |
| 🕰️ **老照片修复节点** | `oldPhotoRestoreNode` | 独立节点，融合 Qwen 扩散与超分管线，支持 **跟随原图 / 1K / 2K / 3K / 4K** 输出尺寸。 |
| 🔍 **图片超分放大节点** | `seedvr2ImageUpscaleNode` | 基于 **SeedVR2 3B**，针对分镜静帧做细节纹理重建与高清放大。 |
| 🎬 **视频超分放大节点** | `seedvr2VideoUpscaleNode` | 基于 **SeedVR2 3B**，将低清预览片段直接放大为高清成片素材。 |
| 🎙️ **视听辅助节点** | `voiceGenerationNode` · `audioGenerationNode` · `frameAnalysisNode` | 内置 TTS 语音生成、音效/音乐生成与视频智能抽帧分析。 |

---

## 🤖 MCP + Agent Skill

在 **设置 → MCP** 开启服务，选择自动识别、Claude Code 或 Codex，点击 **复制安装提示词**，粘贴到可信的目标客户端。提示词包含完整的 [Super-Agent-TV 操作手册](packages/mcp/skills/superAgentTv/SKILL.md)，指导客户端合并原有配置、备份、安装和校验。可使用同一入口更新已有安装。

- 同机优先使用 **stdio**，无需复制访问凭证。**Streamable HTTP** 配置与提示词含凭证，请勿公开或提交到仓库。远程访问请使用 HTTPS。
- 重连后调用 `getAppState({})` 查看已连接界面、实际工具数、应用操作数、缺失的画布工具与手册摘要。多个窗口须按工作区和画布定位，连接列表为空时先打开应用界面。
- 画布工具支持项目与节点操作、批量接线、自动布局和生成。通过 `listAppOperations` 发现媒体报价、余额、进度和豆包/Dola、Muse 原任务复查等操作。中断时先按原任务 ID 查询，避免重复提交。
- **自由画布精细控制**：通过节点函数读取真实布局、批量调整图层与选区、画笔和擦除、设置文字样式和视口、撤销或重做。可本地合成 PNG，也可在确认模型后单独发起生成。参考 [自由画布操作示例](packages/mcp/skills/superAgentTv/SKILL.md#自由画布精细控制)。
- `resources/list` 提供外部手册和已启用的内置技能资料。详细配置、调用示例及升级注意事项见 [MCP 接入指南](packages/mcp/README.md)。

---

## ✨ 更多内置能力

- **☕ 「暖暖的很贴心」默认主题**：全新安装默认启用暖纸底色（`#f5f3ee`）× 陶土暖橘（`#da7756`）× 思源宋体视觉风格，支持随时切换浅色 / 深色 / 跟随系统。
- **🗺️ 3D 白模预演（TrumanMap）**：粘贴剧本即可在 3D 场景中自动搭景、调机位、排角色走位并输出构图参考图回传画布。
- **🔒 纯本地隐私架构 & GitHub 手动检查更新**：零第三方统计与官方云端服务器依赖，项目与密钥 100% 保存在本地；在 **设置 → 关于** 中可随时联网检测本 GitHub 仓库最新版本。

<details>
<summary>📸 展开查看 3D 白模预演实机画面</summary>
<br />
<table>
  <tr>
    <td width="50%">
      <img src="./docs/images/screenshots/trumanMapStreet.webp" alt="3D 白模预演 - 古风长街" width="100%" />
      <p align="center"><sub>3D 白模预演：快速布景、布灯与角色走位</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/images/screenshots/trumanMapTemple.webp" alt="3D 白模预演 - 宫殿鸟瞰" width="100%" />
      <p align="center"><sub>3D 白模预演：多机位取景并导出分镜参考</sub></p>
    </td>
  </tr>
</table>
</details>

---

## 📦 下载与部署

### 1. Windows 一键安装包（推荐 · 开箱即用）

包含内置节点、技能、媒体渠道与 MCP 服务端。安装时按需下载 Bun 运行时。

👉 **[下载最新版 `Super-Agent-TV-1.0.0.5-Setup.exe`（Windows x64）](https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest/download/Super-Agent-TV-1.0.0.5-Setup.exe)**

请使用 EXE 手动升级。[最新发布页](https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest) 集中提供各版本 Windows 安装包和最新版源码压缩包。

### 2. 本地源码运行（Windows / macOS / Linux）

前置环境：[Git](https://git-scm.com/)、[Bun 1.4.5](https://bun.sh/docs/installation)、[FFmpeg](https://ffmpeg.org/)。

```bash
git clone https://github.com/tangyin051212-droid/Super-Agent-TV.git
cd Super-Agent-TV
bun install --frozen-lockfile

# 构建内置节点、工具、Web 前端与服务端
bun run build:server

# 启动本地服务（默认 http://127.0.0.1:3000）
bun run start:server
```

开发模式热重载：`bun run dev`；打包 Windows 安装包：`$env:appVersion = '2.0.13'; bun run package:desktop`。

### 3. Docker Compose 部署

```bash
git clone https://github.com/tangyin051212-droid/Super-Agent-TV.git
cd Super-Agent-TV
docker compose up -d --build
```

> 桌面安装版数据保存在安装目录 `data/`；源码运行保存在仓库 `data/`；Docker 部署保存在容器 `/app/data/` 数据卷中（请勿使用 `docker compose down -v` 以免清空数据）。

---

### 可选：GitHub 错误反馈

报错时点击「反馈到 GitHub」可预览本次诊断日志和提示区域截图。只有点击「确认提交」后，本机服务才会将预览内容写到 `tangyin051212-droid/Super-Agent-TV` 的 `bug-reports` 分支。该分支内容公开可见；请勿提交任何敏感信息。截图仅含报错提示，无法截取时只提交日志，不收集完整屏幕、账号、工作区路径、提示词、堆栈或原始响应。

维护者可以将本机服务的 `SUPER_AGENT_REPORT_GH` 设置为已登录 GitHub CLI 的可执行文件绝对路径。预览前只读检查目标仓库写权限，确认后使用该账号提交，提交者身份公开。另一种方式是在受信任的服务进程配置 `SUPER_AGENT_REPORT_TOKEN`（仅限目标仓库的 Contents 读写权限，优先于 CLI）。配置后重启服务生效。请勿将写入令牌打包到客户端、写进源码或分发给用户。未配置时不会上传。首次提交会创建独立分支，此后每条反馈以一个提交写入 `reports/日期/随机编号/` 下的 `log.json` 和可选的 `error.png`。不写主分支，不强制推送。

## 💬 加入交流群

欢迎扫码加入 **Super-Agent-TV 交流群**，交流自由画布构图、ComfyUI 工作流、MCP 自动化与短剧制作经验，也欢迎提交 [GitHub Issues](https://github.com/tangyin051212-droid/Super-Agent-TV/issues)。

<div align="center">
  <img src="./docs/images/communityQrCode.png" alt="Super-Agent-TV 交流群二维码" width="220" />
  <br />
  <sub>▲ 扫码加入 Super-Agent-TV 交流群</sub>
</div>

---

## 📜 开源许可

本项目采用 [MIT 许可证](./LICENSE) 开源。

<div align="center">
  <img src="./docs/images/footerMotion.svg" alt="Super-Agent-TV Cinema Footer" width="100%" />
</div>
