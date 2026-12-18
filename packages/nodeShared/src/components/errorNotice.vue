<template>
  <span class="errorNotice" role="alert">
    <span ref="summary" class="summary">{{ translate(displayMessage) }}</span>
    <button type="button" @click.stop="openReport">{{ translate('反馈到 GitHub') }}</button>
  </span>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { errorHints, errorKind } from "@super-agent-tv/i18n/errors";
import { translate } from "@super-agent-tv/i18n/vue";

const props = defineProps<{ message: unknown; source?: "node" | "notice" | "startup" | "runtime" }>();
const summary = ref<HTMLElement>();
const kind = computed(() => errorKind(props.message));
// 只放行应用自己定义的媒体状态，供应商自由文本仍使用通用错误提示。
const mediaMessages = new Set([
  "未能进入豆包图片模式，本次未提交。", "豆包页面未找到或未选中所选图片模型，本次未提交。", "豆包页面未能选中所需比例，本次未提交。",
  "豆包图片模型或比例在发送前发生变化，本次未提交。", "豆包输入框或草稿未就绪，本次未提交。", "豆包发送按钮或新对话未就绪，本次未提交。",
  "豆包参考图上传未确认，本次未提交。", "平台未确认本轮消息，请检查原对话。为避免重复生成，未再次发送。",
  "未取回豆包官方原件，请在原对话检查「AI 生成水印设置」和下载提示，再复查原任务。未保存预览或代为确认。",
  "参考图顺序未确认，本次未提交。", "未能进入 Dola 图片模式，本次未提交。", "Muse 参考图未全部就绪，本次未提交。",
  "平台页面连接失败，请检查网络和账号浏览器。", "平台已受理，尚未取得成品，可稍后复查原任务。", "已发现作品，正式文件下载或校验未通过。",
  "生成任务暂时无法完成，请稍后重试。", "发送状态不明，请核对平台原对话，未重复提交。", "未取得生成成品，请核对平台原任务。",
  "视频模式或参数未确认，本次未提交。", "未确认平台受理，请查看原对话，未重复提交。", "本轮成品尚未取回或未通过校验，请复查原任务。",
  "平台要求人工验证，请在平台页面检查。", "平台登录已失效，请检查登录状态。", "平台拒绝视频生成，请检查原任务。",
  "当前生成额度不足，请检查对应平台的额度。", "平台限流，请稍后再试。", "参考素材未就绪，请检查文件和上传状态。",
  "本地保存失败，请检查工作区和磁盘空间。", "平台限流，账号正在冷却，请稍后重试。", "今日图片额度已耗尽，请明天再试。",
  "今日视频额度已耗尽，请明天再试。", "安全验证失败，请在平台完成人机验证后重试。", "登录失效，请在设置中重新登录。",
  "当前账号没有该模型的使用权限，请检查订阅或选择其他模型。", "服务暂时不可用，账号正在临时冷却，请稍后重试。",
  "没有可用于目标平台的账号，请在设置中添加账号。", "目标平台的账号均已停用，请在设置中启用账号。",
  "未能进入视频模式，本次未提交。", "未能确认视频模型，本次未提交。", "视频参考素材未就绪，本次未提交。",
  "视频发送按钮不可用，本次未提交。", "视频草稿未就绪，本次未提交。", "平台尚未返回图片，请查看原对话，未重复提交。",
  "Dola 未确认参考图上传，请检查附件状态，未提交生成。", "Dola 发送按钮不可用，请检查页面提示。", "Dola 发送状态不明，请查看平台原对话。未重复提交。",
  "Dola 输入区域未就绪，未提交生成。", "Dola 未取得符合比例和尺寸要求的原图，未写入画布，请检查原任务。", "等待 Dola 页面或结果超时，请检查原任务。",
  "Dola 限流，请稍后再试。", "Dola 登录已失效，请重新登录。", "请在 Dola 页面完成验证。", "Dola 额度不足。",
  "视频校验失败，未取得符合要求的成品，请核对原任务。", "图片校验失败，未取得符合要求的原图，请核对原任务。",
  "平台要求确认视频参数，请在原对话中核对。", "平台要求付费或授权，请在原对话中自行确认。",
  "视频参数未能核实，本次未提交。", "视频参考图上传入口不明确，本次未提交。", "视频附件数量不符，本次未提交。",
  "Dola 拒绝生成该图片，请修改提示词或参数后重试。", "平台提示该请求需要参考图，请添加参考图后重试。",
  "Dola 返回的图片与参考图或已有结果过于相似，未写入画布，请核对原任务。",
  "平台提示音频涉及版权限制，请修改提示词后重新生成。", "其余任务已复查，部分任务失败、取消或无法恢复，已保留原输出，请核对平台原任务。",
  "视频参考图上传失败，本次未提交。", "视频参考图仍在上传，本次未提交。", "平台服务繁忙，请核对原任务。",
  "已发送，等待生成结果超时，请核对原任务，未重复提交。", "已发送，结果取回中断，请核对原任务，未重复提交。",
]);
const displayMessage = computed(() => {
  const first = typeof props.message === "string" ? props.message.split("\n")[0] : "";
  return first && mediaMessages.has(first) ? first : errorHints[kind.value];
});
let time = Date.now();
watch(() => props.message, () => { time = Date.now(); });

function openReport() {
  window.dispatchEvent(new CustomEvent("superAgentTv:report-error", {
    detail: { kind: kind.value, time, source: props.source ?? "inline", element: summary.value },
  }));
}
</script>

<style scoped lang="scss">
.errorNotice {
  display: inline-flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 10px;
  text-align: start;
  overflow-wrap: anywhere;

  .summary { white-space: normal; line-height: 1.5; }
  button {
    background: none;
    border: none;
    padding: 2px 0;
    color: inherit;
    font: inherit;
    font-size: 12px;
    text-decoration: underline;
    text-underline-offset: 3px;
    cursor: pointer;
  }
}
</style>
