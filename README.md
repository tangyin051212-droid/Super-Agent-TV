<div align="center">

<a href="https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest">
  <img src="./docs/images/heroMotion.webp" alt="Super-Agent-TV · AI 影视导演工作台动效主视觉" width="100%" />
</a>

<br /><br />

<p align="center">
  <a href="https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest">
    <img src="https://img.shields.io/badge/Windows_%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85%E5%8C%85-v1.0.0.2_%E7%AB%8B%E5%8D%B3%E4%B8%8B%E8%BD%BD-da7756?style=for-the-badge&logo=windows&logoColor=white" alt="下载 Windows 安装包" />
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
  <img src="https://img.shields.io/badge/MCP-54_Tools_%7C_61_Ops_%7C_103_Skills-9333ea?style=flat-square" alt="MCP Protocol" />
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
> **豆包（国内豆包 / 海外 Dola）** 与 **Muse** 渠道本质上都是**在本机真实浏览器会话中自动帮你输入提示词、上传参考图并回收结果，绝非逆向协议、非抓包伪造接口、非第三方黑产反代**。
>
> - ✅ **非反代，一般不会封号**：模拟真实用户的正常网页创作流程，不经过公共中转反代池，不共享高危出口 IP。
> - ✅ **登录态与凭证完全本地化**：由你本人在本机扫码/登录，凭据仅存于本地数据目录，内置后台登录态保活。
> - ✅ **多账号池与风控保护**：支持多账号自动轮询、单账号自定义独立代理、代理测速与限流自动冷却恢复。
> - 💡 *请遵守各平台官方使用条款，合理控制并发频率与合规内容。*

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🫘 豆包 / Dola（内置开箱即用）</h3>
      <ul>
        <li>支持 <strong>Seedream 系列生图</strong> 与 <strong>图生视频</strong> 全流程，兼容多参考图与画幅比例同步。</li>
        <li>同时兼容国内 <code>doubao.com</code> 与国际版 <code>dola.com</code> 账号。</li>
        <li>支持多账号池调度、独立代理配置、状态检测与冷却自动恢复。</li>
        <li>自动提取无水印原图与视频结果，按画布规范归档本地资产。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>✨ Muse（内置开箱即用）</h3>
      <ul>
        <li>原生接入 Muse 图像生成工作台，支持画布节点与自由画布直接调用。</li>
        <li>独立后台浏览器会话自动保活登录态，降低创作中途掉线频率。</li>
        <li>在「设置 → Muse 账号」集中管理多账号状态、额度查询与代理连通性测试。</li>
        <li>本地目录完全隔离存储，不经过任何外部中转服务器。</li>
      </ul>
    </td>
  </tr>
</table>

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

内置完整 **MCP（Model Context Protocol）** 服务端与 **Agent Skill** 知识库，支持 **Claude Code、Cursor、Codex、Trae、Antigravity、OpenClaw** 等外部 AI 助手直接操控软件画布：

- **54 个 MCP 工具**：涵盖项目创建/打开、画布切换、节点增删改查、端口连线、自动排版、资产读写、自由画布与媒体生成触发。
- **61 项运维操作（`appOperation`）**：外部 AI 可直接查询/配置豆包、Muse、ComfyUI、本地模型、媒体供应商与节点工具。
- **103 项内置技能资源**：内置完整节点规范、短剧分镜与视频生产工作流指南。
- **双协议 + 一键复制接入**：同时支持 Streamable HTTP 与内置 Bun `stdio`；在 **设置 → MCP** 中开启服务后，点击 **「一键复制安装提示词」**（已自动内嵌地址、Token 与完整 `SKILL.md`）粘贴给 AI 助手即可直接开工。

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

内置独立 Bun 运行时、全部内置节点/技能、四大内置媒体渠道与 MCP 服务端，双击即可安装运行：

👉 **[下载最新版 `Super-Agent-TV-1.0.0.2-Setup.exe`（GitHub Releases）](https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest)**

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

## 💬 加入交流群

欢迎扫码加入 **Super-Agent-TV 交流群**，交流自由画布构图、ComfyUI 工作流、MCP 自动化与短剧制作经验，也欢迎提交 [GitHub Issues](https://github.com/tangyin051212-droid/Super-Agent-TV/issues)。

<div align="center">
  <img src="./docs/images/communityQrCode.png" alt="Super-Agent-TV 交流群二维码" width="220" />
  <br />
  <sub>▲ 扫码加入 Super-Agent-TV 交流群</sub>
</div>

---

## 🙏 开源参考与致谢

**Super-Agent-TV** 借鉴参考自开源项目 [**Toonflow**](https://github.com/HBAI-Ltd/Toonflow-app)，在此基础上持续深度定制与独立演进形成了当前版本。特此注明来源，感谢 [**HBAI-Ltd/Toonflow-app**](https://github.com/HBAI-Ltd/Toonflow-app) 原项目团队与开源社区的贡献。

---

## 📜 开源许可

本项目采用 [MIT 许可证](./LICENSE) 开源。

<div align="center">
  <img src="./docs/images/footerMotion.svg" alt="Super-Agent-TV Cinema Footer" width="100%" />
</div>
