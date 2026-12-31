# Super-Agent-TV 七项需求实现与验收记录

## 1. 参考类型与模型过滤

- `packages/nodeShared/src/modelCompatibility.ts` 统一判断模型的 `text`、单图、多图、首尾帧与混合参考声明。
- 无参考时仅保留声明 `text` 的模型；纯参考编辑/图生视频模型被过滤。
- 混合参考只检查实际接入的媒体类型及数量上限。
- 固定枚举的视频模式不支持视频/音频参考；Muse Video 2 通过混合参考模式支持这两类输入，生图仍限 10 张参考图。
- `packages/providers/builtin/muse.ts` 的视频参考上限为 20 张图片、5 段视频、5 段音频。输出 4–30 整秒，默认 10 秒、720p。
- 用实时 `/api/ai/media/models` 目录执行过滤检查：
  - 生图无参考：不含 `※QwenImage2.1老照片修复`、Ming 图片编辑、Qwen 图片编辑。
  - 视频无参考：不含 SeedVR2、H3 首尾帧、多图参考、多模态参考。
  - 视频接入视频参考：`muse-video` 可选，纯图片参考的豆包模型不可选。
  - 视频接入音频参考：`muse-video` 可选，超过 5 段后不可选。

## 2/6. 视频时长与分辨率规则

- `apps/server/src/utils/comfy/generate.ts`：本地视频声明 4–15 秒及 0.1MP、0.2MP、…、1MP 档位。
- `apps/server/src/utils/comfy/workflow.ts`：实际写入 MiniMax H3 的上游秒数节点与 `ResolutionSelector.megapixels`。
- 真实工作流 `pika_h3_文生视频.json` 已核验：4 秒与 15 秒均正确写入；0.2MP 实际写入 megapixels。
- `packages/nodeShared/src/smartMediaDefaults.ts`：云端仍优先 720p；本地百万像素档位默认 0.9MP（约 720p）。
- `data/providers/doubao.ts`：Seedance 2.5 与 2.5 Flash 声明 10–30 秒。

## 3. 新节点尺寸翻倍

- `packages/nodeScaffold/src/nodeSkeleton.vue` 默认尺寸从 220×136 调整为 440×272。
- `apps/web/src/pages/workspace/panels/canvas/components/nodeMenu.vue`、`useCanvasTools.ts` 与拖放入口统一 440×272。
- 画布实测图片与文本节点 style 及 boundingBox 均为 440×272。

## 4. 自由画布

- `packages/nodes/freeCanvasNode/src/components/freeCanvasEditor.vue` 新增始终可见的「AI 生成（整图）」区域、全局提示词和「提交 AI 生成」。
- 整图提交不传选区；原选区生图保留。
- 新增随指针、笔刷尺寸和缩放变化的 `.brushCursor`，支持画笔/橡皮擦。
- 实测发现首次打开未自动显示后，已补充 `revealBrushCursor()`：打开、切换工具及载入画布时自动将光标放在可见范围内，无需先移动鼠标。
- 自由画布与语音节点 UMD 均重新构建并同步到 `data/nodes`。

## 5. 音频/语音节点合并与本地 TTS

- `packages/nodes/audioGenerationNode/src/index.vue` 合并原音频素材、云端音频生成、音色设计、声音克隆、声音替换。
- 保留上传、素材库、剪辑、调速、语音转文字与参考连线。
- 新增云端音频/音色设计/声音克隆/声音替换模式，使用 `/api/tts/speak` 与 `/api/tts/convert`。
- `apps/server/src/lib/nodeMenu.ts` 默认隐藏旧音频素材与旧语音节点；已有画布仍能加载旧类型。
- 拖放/粘贴音频自动使用统一语音生成节点。
- 本地 TTS 生成状态和停止操作独立于云端任务。
- 模型与服务位于开发目录 `data/model/breeze-tts-2`，主模型为 `breeze-tts-2-q8_0.gguf`（3,568,844,480 字节），8 个已保存音色。
- 实测本地合成：音色设计 3.60s，声音克隆 2.08s，声音替换 3.60s，均 24kHz PCM/WAV。

## 7. 豆包模型与订阅分层

- 新增 Seedream 5.5、5.0 Pro、5.0 Flash；保留 4.5、4.0、3.0。
- 新增 Seedance 2.5 Flash，保留 2.5、2.0、Fast、Mini；订阅模型带「订阅」标签。
- 账号记录新增 `subscription: free | vip` 和识别时间；设置面板有 VIP 标签、订阅开关。
- 账号检测实际打开豆包视频模型菜单，识别每个模型的可用/升级标记。
- 实测账号 #1 自动识别 VIP：2.5、2.5 Flash、2.0、Fast、Mini 均可用。
- 实测账号 #3 自动识别免费：2.5、2.5 Flash、2.0 需升级；Fast、Mini 可用。
- 会员模型只分派 VIP 账号；若页面无法选中目标会员模型，明确失败，不降级为 Fast。
- 普通免费模型仍可按可用模型降级；VIP 标记不会因额度/健康状态变化丢失。

## 构建

- 服务端 `tsc --noEmit`：除仓库既有根目录 `electrobun.config.ts` 缺失类型声明外，服务端源码无错误。
- 服务端、Web、图片生成、视频生成、统一语音、自由画布均构建成功。
- 最终服务：`http://localhost:3001`。
