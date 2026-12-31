# 音频生成（统一音频 / 语音 / 音乐节点）

统一音频节点 `remote-audioGenerationNode` 整合了原音频素材节点、云端音频/音乐生成与本地 Breeze-TTS-2 语音能力，并内置音频后期处理与 MCP/Agent 可调用的节点函数。旧 `audioNode`、`voiceGenerationNode` 仅用于兼容历史画布，新建音频、配音或音乐请优先使用本节点。

## 四种模式（voiceMode）

1. **云端音频 / 音乐（`cloud`）**：
   - 根据提示词、文本及可选参考生成音频或音乐；模型列表来自媒体模型设置中的 `type: "audio"` 模型，按当前已连接参考过滤兼容项（`getConfig.models`）。
   - 音乐模型示例：
     - **SeedMusic 音乐（`doubao` / `doubao-music`）**：纯文本模式（`mode: ["text"]`，不接图片/音频参考），走豆包官方音乐技能，从豆包账号额度点数扣点（无每日免费额度），不支持 Dola。曲风、情绪、男声/女声等要求直接写进提示词（主题字段截取前约 380 字符）。
     - **Gemini Music（Lyria，`geminiWeb` / `gemini-web-music`）**：支持纯文本，或最多 10 张图片 / 1 段视频作为视觉上下文（不支持音频参考）；`other` 参数：`duration`（`short` 约 1 分钟 / `full` 约 2–3 分钟）、`vocals`（`auto` / `instrumental` 纯音乐 / `vocal` 包含人声）、`genre`（流派字符串，常见中文流派自动转英文提示）；输出固定 `mp3`。
   - 非音乐云端配音模型按需设置语种（`zh-CN`/`en`）、采样率（8000/16000/24000/48000）、格式（`wav`/`mp3`/`pcm`/`ogg_opus`）及模型 `rules` 自定义参数 `other`。
2. **音色设计（`design`）**：本地 Breeze-TTS-2，用朗读文本 `text`（或提示词 `prompt`）与音色描述 `instruction` 合成全新音色。
3. **声音克隆（`clone`）**：本地 Breeze-TTS-2，用待朗读文本 + 已保存音色 `voiceId`，或参考音频 `reference` + 准确参考文本 `refText` 克隆声音。
4. **声音替换（`convert`）**：本地 Breeze-TTS-2，保留原录音 `source`（或连入的上游音频）的台词与节奏，替换为 `voiceId` 或参考音频音色。

## 界面使用与输入限制

- 输入端口 `in` 接受图片、视频、音频和文本：文本数量不限；图片/视频上下文最多 10 个；音频参考最多 1 个；图片/视频与音频参考互斥（模型还需满足自身 `mode` 声明）。
- 输出端口 `audio` 输出 `AUDIO`。生成后可播放、下载、剪辑、变速、转文字或替换音频；处理时旧文件保留，失败或取消不会清空已有输出。
- 本地 Breeze-TTS-2 模型未安装时界面提供一键下载；服务按需拉起。

## MCP / Agent 节点函数（通过 `nodeTools` / `batchNodeTools` 调用）

先用 `getNodeTools` 核对实际注册函数的 `parameters` 再填 `args`：

- `node:setPrompt`：`{ prompt }` 写提示词（本地语音模式同步写入 `text`），不启动生成。
- `node:getConfig`：读取当前配置、`models`（当前参考兼容模型，含 `rules` 与 `isMusicModel`）、`allModels`（含兼容标记）、`referenceCounts`、`voices`、`languages/sampleRates/formats` 与 `audioToolActions`。
- `node:setConfig`：改模式、模型、语种/采样率/格式/`other` 或本地语音参数，不启动生成。会校验模型与当前参考兼容、校验 `other` 字段名与 `rules` 选项/数值范围，不会静默替换为其他模型。
- `node:setAudio`：`{ path, mimeType }` 将工作区已有音频设为当前节点输出。
- `node:generateAudio`：按当前 `voiceMode` 后台**非阻塞**启动（`cloud`、`design`、`clone`、`convert` 均立即返回 `{ status: "generating", voiceMode }`）。用 `node:getGenerationStatus` 查询 `status/progress/outputs/error/activeTaskKind`，用 `node:cancelGeneration` 停止。
- `node:generateMusic`：音乐生成专用入口（自动设 `cloud`、选兼容音乐模型、写提示词、配 `duration`/`vocals`/`genre` 并后台启动），返回 `{ status: "generating", providerId, modelId }`。
- `node:processAudio`：本地音频后期处理（FFmpeg 或本地 ONNX 模型，无需打开弹窗，输出到 `资产/<画布名>/音频/<nodeId>/tool-.../` 独立目录，不覆盖原文件）：
  - 默认只返回 `outputs` 文件列表；传 `applyToOutput: true` 可将首个音频结果直接设为当前节点输出。
  - 可用 `source` 指定任意工作区音频作为输入（省略则用节点当前音频）。
  - 支持动作见 `processAudio` 的 `action` 枚举与各自参数（剪辑、拆分、变速、拼接、循环、倒放、音量、去静音、淡入淡出、人声闪避配乐 `duckMusic`、替换对白、降噪、滤波、人声伴奏分离 `separateVocals`、AI 人声降噪、缩短停顿、字幕转写 `transcribe`、均衡器、升降调、混响）。
- `node:getGenerationStatus` / `node:cancelGeneration`：统一查询与取消云端生成、本地语音合成和正在运行的 `processAudio` 任务。

## 许可说明

<details>
<summary>demucs-web 频谱处理组件许可</summary>

MIT License

Copyright (c) 2024

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

</details>
