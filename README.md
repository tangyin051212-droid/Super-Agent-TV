<div align="center">

<a href="https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest">
  <img src="./docs/images/heroMotion.webp" alt="Super-Agent-TV · AI 影视导演工作台动效主视觉" width="100%" />
</a>

<br /><br />

<p align="center">
  <a href="https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest">
    <img src="https://img.shields.io/badge/Windows_%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85%E5%8C%85-v1.0.0.6_%E9%A2%84%E8%A7%88%E7%89%88-da7756?style=for-the-badge&logo=windows&logoColor=white" alt="下载 Windows 预览版安装包" />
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
  <a href="#chatgpt-gemini">ChatGPT 与 Gemini</a> ·
  <a href="#doubao-dola-muse">豆包/Dola 与 Muse</a> ·
  <a href="#free-canvas">自由画布</a> ·
  <a href="#-comfyui-本地工作流与专用增强节点">ComfyUI</a> ·
  <a href="#-mcp--agent-skill">MCP & Skill</a> ·
  <a href="#-下载与部署">下载安装</a> ·
  <a href="#-加入交流群">交流群</a> ·
  <a href="#-开源许可">开源许可</a>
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

<br />

### 五大账号登录平台与云端/本地模型双轨并行

| 平台 / 渠道 | 接入方式 | 支持能力 | 账号资料与额度识别 |
| --- | --- | --- | --- |
| **ChatGPT 网页版** | 本机独立 WebView2 登录窗口 / 导入会话 JSON、Cookie | 文生图、参考图改图，接入图片节点与自由画布 | 头像、昵称、邮箱、套餐（Free / Plus / Pro / Team 等）、5 小时/周窗口及免费版 24 小时额度 |
| **Gemini 网页版** | 前台独立可见 Chrome 登录窗口 / 导入 Cookie | 网页生图、**Veo 视频生成**（真实任务跟踪与原片 MP4 取回） | 头像、名称、邮箱、订阅套餐（如 Pro）、5 小时与每周额度使用情况 |
| **豆包 / Dola** | 本机独立浏览器登录 / 导入 Cookie | Seedream 系列生图、Seedance 图生视频、多参考图与画幅同步 | 头像、昵称、手机号或邮箱、订阅套餐、**统一点数池余额**与最近消耗 |
| **Muse** | 本机独立浏览器登录 / 导入 Cookie | 图像生成、视频生成、高清原片取回 | 头像、名称、邮箱、套餐、**词元（Token）额度** |
| **API 供应商 & 本地 ComfyUI** | 在「媒体模型」配置 API Key 或本地 ComfyUI 地址 | 文本、图像、视频、TTS 语音、音乐音效、透明底 RGBA、超分放大等 | 模型选择管理统一置顶排序，API 模型与账号登录平台分页面清晰管理 |

> [!TIP]
> **ChatGPT 与 Gemini 网页生图** 只接收本轮回复的成图。看到“图片已准备就绪”等提示后，节点会继续在原会话等待图片。平台只返回文字、取图失败，或客户端重启后无法恢复原任务时，节点会显示原因，不会自动追发指令。请先在平台确认原任务，避免重复消耗额度。

---

<a id="free-canvas"></a>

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
| 🔀 **多生图引擎一键切换** | 右侧直接切换 **ComfyUI 本地模型**（Qwen Image 2.1 改图 / MOSS-Image 布局 / **MJ 风格 Krea2 双采**）、**ChatGPT**、**Gemini**、**豆包（Dola）**、**Muse** 或云端 API 模型。 |
| 🔗 **工作流原生串联** | 作为画布节点运行，生成结果自动保存至项目资产目录，并可无缝连向下游视频生成或高清放大节点。 |

---

<a id="chatgpt-gemini"></a>

## 💬 ChatGPT 与 Gemini 原生工作台

除豆包、Dola 与 Muse 外，Super-Agent-TV 同样原生集成了 **ChatGPT 网页账号** 与 **Gemini 网页账号**，登录一次即可在画布节点中直接调用网页版额度生图、生视频，无需额外申请 API Key。

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>💬 ChatGPT 网页账号（内置开箱即用）</h3>
      <ul>
        <li><strong>网页生图直连画布</strong>：使用 Windows 原生 WebView2 组件运行 <code>chatgpt.com</code>，支持文生图与参考图改图，结果自动归档到项目资产并接入下游图生视频或超分节点。</li>
        <li><strong>参考图生成</strong> 只识别本轮助手回复的成图，过滤上传的参考图及其压缩副本。平台回复的文字单独展示，不能作为图片结果。</li>
        <li><strong>登录后自动关窗 + 自动识别</strong>：点击「打开登录窗口」弹出独立可见窗口，在窗口内完成登录（含人机验证）后，系统捕获凭据<strong>立即自动关闭登录窗口</strong>，不再把登录后的页面留在桌面。</li>
        <li><strong>后台自动补齐整套资料</strong>：关窗后自动识别头像、昵称、邮箱、订阅套餐（Free / Plus / Pro / Team 等）与额度（5 小时窗口、周窗口、免费版 24 小时额度），网络短暂抖动会自动重试，无需手动点「重新识别」。</li>
        <li><strong>多种凭据导入方式</strong>：支持直接粘贴会话 JSON（含 <code>accessToken</code>）、完整 Cookie 或 <code>__Secure-next-auth.session-token</code> 导入，自动合并同一邮箱的重复卡片。</li>
        <li><strong>会话与隐私隔离</strong>：每个账号使用独立的本地 WebView2 用户目录，不读取或污染你日常使用的个人浏览器配置。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>✨ Gemini 网页账号（生图 + Veo 视频）</h3>
      <ul>
        <li><strong>独立可见登录窗口</strong>：点击「打开登录窗口」直接在前台弹出独立可见的 Chrome 窗口并置顶，登录稳定后自动关闭窗口并识别账号。</li>
        <li><strong>生图与 Veo 视频生成</strong>：支持 Gemini 网页图片生成与 <strong>Veo 视频生成</strong>，自动创建真实持久会话任务，生成完成后通过官方「下载视频」通道稳定取回高清 MP4，不会把纯文字回复误判为视频。</li>
        <li><strong>原会话取图</strong> 支持先收到文字再出现图片的回复。登录失效时请到设置中重新登录。浏览器沿用本机代理。</li>
        <li><strong>套餐与额度实时读取</strong>：自动识别头像、名称、邮箱、订阅套餐（如 Pro）以及 5 小时窗口、每周额度的使用比例与重置时间。</li>
        <li><strong>会话持久不掉线</strong>：登录状态保存在账号原生配置目录中，并使用匹配的 Chrome 客户端标识维持会话，避免无头标识或跨目录复制 Cookie 导致 Google 退出登录。</li>
        <li><strong>支持导入 Cookie</strong>：也可通过导入 Cookie 快速添加账号，导入后立即执行整套资料与额度识别。</li>
      </ul>
    </td>
  </tr>
</table>

五个登录平台（ChatGPT / Gemini / 豆包 / Dola / Muse）共用同一套简洁的账号管理体验：

- **顶部仅保留三个入口**：`打开登录窗口`、`导入 Cookie`、`刷新`。
- **账号卡片信息一致**：头像、名称、邮箱或手机号、套餐标签、状态与额度一目了然。
- **统一五个操作**：`重新识别`（一次性刷新整套资料与额度）、`打开账号`（直达对应平台真实页面，而非泛泛首页）、`重新登录`、`删除账号`、`启用 / 停用`。
- **状态准确不误导**：明确区分 `正常可用`、`额度冷却中`、`网络连接异常`（保留已识别资料并显示提示）与 `登录已过期`（提供重新登录入口），额度读取失败不会清空已识别成功的账号资料。

---

<a id="doubao-dola-muse"></a>

## 🫘 豆包（Dola）与 Muse 原生工作台

> [!IMPORTANT]
> **实现原理与账号安全说明**
>
> **豆包、Dola 与 Muse** 使用本机浏览器打开平台官网，输入提示词、上传参考素材并取回生成结果。
>
> - 在「设置 → 豆包 / Dola 账号」或「设置 → Muse 账号」点击「打开登录窗口」。登录完成后自动关闭本次登录窗口并自动识别头像、昵称、联系方式、套餐与剩余额度；也可点击「导入 Cookie」粘贴凭据快速添加。
> - Google 授权、人工验证或平台安全校验需要在打开的登录窗口内由本人完成。通过「打开账号」打开的官网页面由你自行查看和关闭。
> - 浏览器在各账号独立的本地目录中保存会话与 Cookie，请勿分享或外泄会话目录。日常生成在后台进行。
> - **自动重试与换号**：遇到额度耗尽、限流、网络异常、登录失效或平台只返回文字而未生成媒体时，系统会自动重试并切换到其他可用账号继续任务，直至成功取回（仅用户主动取消才终止）。请合理控制并发频率并遵守各平台官方使用条款。
> - 豆包 / Dola 遇到平台风控或明确要求验证时，会在卡片上标明原因；完成官网验证并重新识别或重新登录后即可恢复。
> - Dola 的 Google 登录在单独的系统浏览器窗口完成，请等页面返回 Dola 后再关闭。Google 可能限制嵌入式或由软件控制的浏览器，详见[使用支持的浏览器登录](https://support.google.com/accounts/answer/7675428?hl=zh-Hans)。
> - 💡 *请遵守各平台官方使用条款，合理控制并发频率与合规内容。*

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🫘 豆包 / Dola（内置开箱即用）</h3>
      <ul>
        <li>支持 <strong>Seedream 系列生图</strong> 与 <strong>Seedance 图生视频</strong> 全流程，兼容多参考图与画幅比例同步。</li>
        <li>同时兼容国内 <code>doubao.com</code> 与国际版 <code>dola.com</code> 账号，各自独立调度互不串号。</li>
        <li>登录或导入后自动识别昵称、头像、脱敏手机号/邮箱、订阅套餐与<strong>统一点数余额</strong>。</li>
        <li><strong>统一点数池展示</strong>：前端只显示剩余点数、更新状态与最近点数消耗记录，不展示内部调度分级细节；积分用完后自动切换其他有点数的账号。</li>
        <li><strong>真实消耗记录</strong>：按「生成前后官方余额差值 → 同模型同参数历史均值 → 默认估算」的优先级记录图片与视频的点数消耗。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>✨ Muse（内置开箱即用）</h3>
      <ul>
        <li>原生接入 Muse <strong>图像生成与视频生成</strong>，支持画布节点与自由画布直接调用。</li>
        <li>自动识别头像、名称、邮箱、订阅套餐与<strong>词元（Token）余额</strong>；「重新识别」一次性刷新全部身份资料与额度。</li>
        <li>支持按账号设置网络代理；本地目录完全隔离存储，不经过任何外部中转服务器。</li>
        <li>遇到 Muse 只返回文字说明而未真正开始生成视频时，自动识别并切换账号重试，不再卡在「正在取回」。</li>
        <li>成片生成后通过官方原片通道分块下载高码率 MP4 并自动校验分辨率与时长。</li>
      </ul>
    </td>
  </tr>
</table>

豆包 / Dola 现在图片与视频共用账号积分点数池，积分耗尽即无法继续生图或生视频。点数实际扣减以各账号官网「订阅与额度管理」页面、<a href="https://lf9-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/grace_legal/doubao_member_copywrite_for_ai.html">豆包额度说明</a>和<a href="https://www.doubao.com/legal/ey01">付费服务协议</a>为准。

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
| 🎙️ **统一音频与视听辅助节点** | `audioGenerationNode` · `voiceGenerationNode` · `frameAnalysisNode` | 统一音频节点支持云端配音与音乐生成（SeedMusic、Gemini Music / Lyria）、本地 Breeze-TTS-2 音色设计与声音克隆/替换，以及人声伴奏分离、降噪、剪辑、混响等后期处理与 MCP 函数调用；另配视频智能抽帧分析。 |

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

- **🧠 模型选择管理**：统一维护文本、图片、视频、音频模型的显示隐藏与置顶顺序，即时同步到画布节点选择器、媒体模型下拉框与默认模型；「媒体模型」设置页仅管理 API 供应商，ChatGPT / Gemini / 豆包 / Dola / Muse 等登录型平台统一在各自账号页管理。
- **☕ 「暖暖的很贴心」默认主题**：全新安装默认启用暖纸底色（`#f5f3ee`）× 陶土暖橘（`#da7756`）× 思源宋体视觉风格，支持随时切换浅色 / 深色 / 跟随系统。
- **🗺️ 3D 白模预演（TrumanMap）**：粘贴剧本即可在 3D 场景中自动搭景、调机位、排角色走位并输出构图参考图回传画布。
- **桌面更新** 默认在启动时检查 GitHub 新版本。可在 **设置 → 关于** 关闭自动检查或手动检查。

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

**当前预览版：`v1.0.0.6`**（预览版安装包，仅用于测试新功能，不替代 1.0.0.5 正式版）。包含内置节点、技能、媒体渠道与 MCP 服务端，内置 WebView2 运行依赖，安装时按需下载 Bun 运行时。

👉 **[下载预览版 `Super-Agent-TV-1.0.0.6-Setup.exe`（Windows x64）](https://github.com/tangyin051212-droid/Super-Agent-TV/releases/download/v1.0.0.6/Super-Agent-TV-1.0.0.6-Setup.exe)**

手动升级预览版时，请先保存工作并退出客户端，在原目录运行覆盖安装，保留同目录的 `data/`。预览版可能包含未完全验证的变化，正式使用请继续选择 [1.0.0.5 正式版](https://github.com/tangyin051212-droid/Super-Agent-TV/releases/tag/v1.0.0.5)。

### 2. 本地源码运行（Windows / macOS / Linux）

前置环境：[Git](https://git-scm.com/)、[Bun 1.4.5](https://bun.sh/docs/installation)、[FFmpeg](https://ffmpeg.org/)（Windows 下使用 ChatGPT 网页账号需系统已安装 Microsoft Edge WebView2 Runtime，Windows 10/11 一般已内置）。

```bash
git clone https://github.com/tangyin051212-droid/Super-Agent-TV.git
cd Super-Agent-TV
bun install --frozen-lockfile

# 构建内置节点、工具、Web 前端与服务端
bun run build:server

# 启动本地服务（默认 http://127.0.0.1:3000）
bun run start:server
```

开发模式使用 `bun run dev`。在 PowerShell 中运行 `$env:appVersion = '1.0.0.6'; $env:NODE_ENV = 'production'; bun run package:desktop` 打包本次 Windows 构建。

### 桌面更新与覆盖安装

从 `1.0.0.6` 起，桌面客户端默认在每次启动时检查 GitHub Releases。已选择自定义更新源的用户沿用该设置。发现新版本时可选择以下操作。

- **暂不提示** 仅跳过这次提醒，下次启动重新检查。
- **永不提示** 关闭自动检查。进入 **设置 → 关于** 可重新开启，也可在关闭时选择 **检查更新**。
- **立即下载安装** 先下载并校验安装包。网络中断或退出后，可在更新弹窗选择 **继续下载**。保存工作后点击 **重启并安装**，Windows 会在原目录更新应用并保留数据。若发布页缺少可验证的安装包，请从 GitHub 手动下载。

### 每次构建新版本前

1. 必须与上一正式版本逐项比较。先核对 Git 标签和发布包，再运行 `git log <上一正式标签>..HEAD` 和 `git diff <上一正式标签>`，包括尚未提交的改动。本次预览版从 `v1.0.0.5` 正式版构建。
2. 将用户可见的新增、修复、行为变化和升级注意事项同步到 [更新日志](CHANGELOG.md) 和 [客户端更新说明](apps/web/src/components/updateBox/updateNotes.ts)。确认安装包、应用版本、更新说明和待发布标签一致。保留上一正式版记录。
3. 在独立目录验证覆盖安装和首次启动，核对弹窗明确显示本次更新、原目录和用户数据保留。核对发布资产的版本、文件名与 SHA-256 后再发布。在测试通过前不得提交或发布本次构建。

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
