<img src="https://capsule-render.vercel.app/api?type=waving&color=gradient&customColorList=6,11,20&height=200&section=header&text=Super%20Agent%20TV&fontSize=76&fontColor=ffffff&animation=fadeIn&fontAlignY=50" alt="Super Agent TV" width="100%" />

<div align="center">

<p align="center">
  <img src="./docs/images/superAgentTvLogo.png" alt="Super Agent TV Logo" width="160" height="160" />
</p>

<h1 align="center">Super Agent TV｜开源 AI 短剧、漫剧与视频创作平台</h1>

<a href="https://git.io/typing-svg">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme-typing-svg.demolab.com?font=Fira+Code&size=36&duration=3000&pause=1000&color=FFFFFF&center=true&vCenter=true&width=680&lines=Super+Agent+TV;%E8%87%AA%E7%94%B1%E7%94%BB%E5%B8%83+%C2%B7+%E8%B1%86%E5%8C%85+%C2%B7+Muse+%C2%B7+ComfyUI;%E8%AE%A9%E7%81%B5%E6%84%9F%E6%88%90%E4%B8%BA%E7%9C%8B%E5%BE%97%E8%A7%81%E7%9A%84%E6%95%85%E4%BA%8B" />
    <img src="https://readme-typing-svg.demolab.com?font=Fira+Code&size=36&duration=3000&pause=1000&color=000000&center=true&vCenter=true&width=680&lines=Super+Agent+TV;%E8%87%AA%E7%94%B1%E7%94%BB%E5%B8%83+%C2%B7+%E8%B1%86%E5%8C%85+%C2%B7+Muse+%C2%B7+ComfyUI;%E8%AE%A9%E7%81%B5%E6%84%9F%E6%88%90%E4%B8%BA%E7%9C%8B%E5%BE%97%E8%A7%81%E7%9A%84%E6%95%85%E4%BA%8B" alt="Super Agent TV · 自由画布 · 豆包 · Muse · ComfyUI" width="680" />
  </picture>
</a>

<p align="center">
  <a href="https://github.com/tangyin051212-droid/Super-Agent-TV/stargazers">
    <img src="https://img.shields.io/github/stars/tangyin051212-droid/Super-Agent-TV?style=for-the-badge&logo=github" alt="Stars" />
  </a>
  <a href="https://github.com/tangyin051212-droid/Super-Agent-TV/network/members">
    <img src="https://img.shields.io/github/forks/tangyin051212-droid/Super-Agent-TV?style=for-the-badge&logo=github&color=orange" alt="Forks" />
  </a>
  <a href="https://github.com/tangyin051212-droid/Super-Agent-TV/issues">
    <img src="https://img.shields.io/github/issues/tangyin051212-droid/Super-Agent-TV?style=for-the-badge&color=F48D73" alt="Issues" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge" alt="MIT License" />
  </a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />&nbsp;
  <img src="https://img.shields.io/badge/Bun-1.4.5-14151A?style=for-the-badge&logo=bun&logoColor=white" alt="Bun 1.4.5" />&nbsp;
  <img src="https://img.shields.io/badge/Vue-3-42B883?style=for-the-badge&logo=vuedotjs&logoColor=white" alt="Vue 3" />&nbsp;
  <img src="https://img.shields.io/badge/Desktop-Electrobun-8257E5?style=for-the-badge" alt="Electrobun" />
</p>

</div>

---

## 🌟 项目简介

**Super Agent TV** 是一款开源的 AI 短剧、漫剧与视频创作平台，融合**自由画布**、**无限节点工作流**、**AI Agent 协同**与**多渠道模型接入**。支持原生接入**豆包（Dola）**、**Muse** 与 **ComfyUI 本地工作流**，覆盖从剧本分镜、角色/场景生成、自由拼板排版、图生视频到超分修复的全流程创作。

---

## ✨ 核心功能

| 能力模块 | 说明 |
| --- | --- |
| 🎨 **自由画布（Free Canvas）** | 内置自由画布编辑器与区域框控排版，支持多图参考融合、局部构图控制与可视化自由拼板。 |
| 🫘 **原生接入豆包（Dola）** | 内置豆包生图（Seedream 系列）与图生视频渠道，支持多账号池轮询、登录态捕获、自定义代理与冷却自动恢复。 |
| ✨ **原生接入 Muse** | 内置 Muse 图像生成渠道，支持多账号管理、登录态自动保活、额度查询与代理测试。 |
| ⚙️ **ComfyUI 本地工作流** | 深度集成 Qwen Image 2.1、Ming Image 0.2（含透明底 RGBA）、MOSS-Image、MiniMax H3 等本地工作流，支持画幅比例、分辨率档位与 MJ 风格双采。 |
| 🖼️ **专用图像/视频增强节点** | 内置独立**老照片修复**（支持跟随原图 / 1K / 2K / 3K / 4K 输出尺寸）、**SeedVR2 3B 图片放大**、**SeedVR2 3B 视频放大**与**语音生成（TTS）**节点。 |
| 🔗 **无限画布与规范资产管理** | 剧本、角色、场景、音视频节点连线复用，按画布与媒体类型自动归档本地资产目录。 |
| 🎬 **3D 白模预演与分镜** | 粘贴剧本即可 3D 搭景、自动分镜排走位，并将预演分镜一键导回画布用于视频生成。 |
| 🤖 **AI 助手与 MCP 扩展** | AI Agent 可直接读写与编排画布节点，支持 MCP 协议与多模型协同创作。 |
| 🏠 **全平台本地自部署** | 支持 Windows、macOS、Linux 本地源码运行与 Docker 容器部署，数据完全保存在本地。 |

**典型创作流程**：剧本分镜 → 角色与场景设定 → 自由画布 / 白模预演 → 多渠道（豆包 / Muse / ComfyUI / 云端 API）生图生视频 → 超分修复与配音导出。

---

## 🚀 快速开始

### 1. 本地源码运行（推荐）

需要安装 [Git](https://git-scm.com/)、[Bun 1.4.5](https://bun.sh/docs/installation) 与 [FFmpeg](https://ffmpeg.org/)。

```bash
git clone https://github.com/tangyin051212-droid/Super-Agent-TV.git
cd Super-Agent-TV
bun install --frozen-lockfile

# 构建内置节点、工具、Web 与 Server
bun run build:server

# 启动本地服务（默认端口 3000）
bun run start:server
```

启动后在浏览器访问 `http://127.0.0.1:3000` 即可使用。

如需开发模式热重载：

```bash
bun run dev
```

### 2. Docker Compose 部署

需要安装 [Docker Engine](https://docs.docker.com/engine/install/) 与 Docker Compose：

```bash
git clone https://github.com/tangyin051212-droid/Super-Agent-TV.git
cd Super-Agent-TV
docker compose up -d --build
```

常用运维命令：

```bash
docker compose logs -f   # 查看运行日志
docker compose stop      # 停止服务
docker compose start     # 重新启动
docker compose down      # 删除容器（保留数据卷）
```

> **数据说明**：直接部署时配置与工作区保存在仓库 `data/` 目录；Docker 部署保存在容器 `/app/data/` 数据卷中，请勿使用 `docker compose down -v` 以免清空数据。

---

## ⚙️ 模型渠道配置

在应用右上角 **设置** 中可按需配置：

- **豆包（Dola）**：添加账号、扫码/登录捕获、代理检测与多账号并发池。
- **Muse**：添加账号、登录保活、代理配置与额度监控。
- **ComfyUI 本地服务**：填写本地 ComfyUI 地址（默认 `http://127.0.0.1:8188`），自动扫描并加载工作流。
- **云端模型 API**：支持 OpenAI 兼容协议及主流图文/视频生成模型 API Key 配置。

---

## 📜 开源许可

本项目采用 [MIT 许可证](./LICENSE) 开源。

<img src="https://capsule-render.vercel.app/api?type=waving&color=gradient&customColorList=6,11,20&height=90&section=footer" alt="Super Agent TV Footer" width="100%" />
