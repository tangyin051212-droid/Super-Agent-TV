<template>
  <div class="privacy">
    <section class="settingSection" aria-labelledby="localRunTitle">
      <h3 id="localRunTitle">本地优先运行</h3>
      <p class="description">
        Super-Agent-TV 采用本地优先架构，您的项目文件、画布数据、素材库、本地记忆与模型密钥均保存在本机数据目录中，不会连接任何官方云端统计服务器或上报使用行为数据。
      </p>
    </section>

    <section class="settingSection" aria-labelledby="networkTitle">
      <h3 id="networkTitle">联网说明</h3>
      <ul class="networkList">
        <li>版本更新：正式桌面版启动时默认向 GitHub 或您配置的更新源检查新版本。可在「设置 → 关于」关闭启动提醒，仍可手动检查。</li>
        <li>错误反馈：仅在您预览并确认后，才会向 GitHub 公开提交诊断日志和报错提示截图，不包含完整屏幕、项目内容或原始异常。</li>
        <li>AI 模型调用：仅在您主动配置并调用第三方模型服务或内置渠道时，向对应的模型接口发起请求。</li>
      </ul>
    </section>
  </div>
</template>

<script setup lang="ts">
</script>

<style lang="scss" scoped>
.privacy {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 0 4px 8px;

  .settingSection {
    min-width: 0;

    h3 {
      margin: 0 0 10px;
      color: var(--el-text-color-primary);
      font-size: 14px;
      font-weight: 600;
    }

    .description {
      margin: 0;
      color: var(--el-text-color-secondary);
      font-size: 13px;
      line-height: 1.7;
    }

    .networkList {
      margin: 0;
      padding-left: 18px;
      color: var(--el-text-color-secondary);
      font-size: 13px;
      line-height: 1.7;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
  }
}
</style>
