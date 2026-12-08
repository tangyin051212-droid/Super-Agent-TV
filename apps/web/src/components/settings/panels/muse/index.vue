<template>
  <div class="musePanel">
    <section class="settingSection" aria-labelledby="museOverviewTitle">
      <div class="settingHeader">
        <div class="headerTitleGroup">
          <h3 id="museOverviewTitle">Muse 账号池</h3>
          <el-tag size="small" :type="chromiumTagType" effect="plain">
            {{ chromiumTagLabel }}
          </el-tag>
          <el-tag v-if="status?.browserRunning" size="small" type="success" effect="plain">工作浏览器运行中</el-tag>
        </div>
        <div class="headerActions">
          <el-button
            type="primary"
            size="small"
            :icon="IconBrowser"
            :loading="startingLogin"
            @click="loginActive ? openDirectLoginDialog() : handleQuickLogin()">
            {{ loginActive ? "继续登录" : "登录 Muse 账号" }}
          </el-button>
          <el-button size="small" :icon="IconCookie" @click="openImportDialog">导入 Cookie</el-button>
          <el-button
            size="small"
            :icon="IconActivity"
            :loading="keepaliveBusy"
            :disabled="!accounts.length"
            @click="handleKeepaliveAll">
            一键保活
          </el-button>
          <el-button text size="small" :icon="IconRefresh" :loading="loading" @click="refreshStatus">刷新</el-button>
        </div>
      </div>

      <p class="description">
        画布已内置 Muse（<code>muse.ai</code>）生图与生视频引擎，无需启动外部 <code>muse2api</code> 服务。在这里登录或导入账号后，可直接在画布节点中选择
        <strong>Muse (内置)</strong> 的 <code>Muse Image</code> / <code>Muse Video</code> 模型使用。
      </p>

      <div v-if="stats" class="statsBar">
        <div class="statCard">
          <span class="statLabel">总账号</span>
          <strong class="statValue">{{ stats.total }}</strong>
        </div>
        <div class="statCard">
          <span class="statLabel">已启用</span>
          <strong class="statValue">{{ stats.enabled }}</strong>
        </div>
        <div class="statCard ok">
          <span class="statLabel">正常</span>
          <strong class="statValue">{{ stats.ok }}</strong>
        </div>
        <div class="statCard error">
          <span class="statLabel">异常</span>
          <strong class="statValue">{{ stats.error }}</strong>
        </div>
        <div class="statCard warn">
          <span class="statLabel">临期 / 过期</span>
          <strong class="statValue">{{ stats.expiringSoon + stats.expired }}</strong>
        </div>
        <div class="statCard">
          <span class="statLabel">执行中</span>
          <strong class="statValue">{{ stats.busy }}</strong>
        </div>
      </div>

      <div v-if="loginState && (loginState.active || loginNoticeVisible)" class="loginBanner" :class="loginBannerClass">
        <div class="loginBannerBody">
          <div class="loginBannerTitle">
            <span>{{ loginBannerTitle }}</span>
            <el-tag size="small" :type="loginTagType" effect="plain">{{ loginStatusLabel }}</el-tag>
          </div>
          <p class="loginBannerMessage">{{ loginState.message }}</p>
        </div>
        <div class="loginBannerActions">
          <el-button
            v-if="loginState.active && (loginState.mode !== 'session' || !desktopVisible)"
            type="primary"
            size="small"
            :icon="IconBrowser"
            @click="openDirectLoginDialog">
            继续填写登录
          </el-button>
          <el-button v-if="loginState.active && desktopVisible" type="primary" plain size="small" @click="handleFocusChrome">
            前置 Chrome 窗口
          </el-button>
          <el-button v-if="loginState.active" size="small" :loading="captureBusy" @click="handleCaptureNow">
            {{ loginState.mode === "session" ? "已完成，同步并关闭" : "立即读取登录态" }}
          </el-button>
          <el-button v-if="loginState.active" size="small" @click="handleCancelLogin">
            {{ loginState.mode === "session" ? "关闭会话" : "取消登录" }}
          </el-button>
          <el-button v-else text size="small" @click="loginNoticeVisible = false">关闭</el-button>
        </div>
      </div>

      <el-alert v-if="loadError" :title="loadError" type="error" :closable="false" showIcon class="panelAlert" />
    </section>

    <section class="settingSection" aria-labelledby="museAccountsTitle">
      <div class="settingHeader">
        <h3 id="museAccountsTitle">已配置账号（{{ accounts.length }}）</h3>
        <span v-if="status?.keepalive.lastRunAt" class="keepaliveHint">
          最近保活：{{ formatTime(status.keepalive.lastRunAt / 1000) }}
        </span>
      </div>

      <div v-if="!loading && !accounts.length" class="emptyBox">
        <p class="emptyTitle">暂未添加 Muse 账号</p>
        <p class="emptyDesc">点击「登录 Muse 账号」直接在当前页面完成 <code>muse.ai</code> 登录，登录成功后将自动读取完整 Cookie 并保存账号。</p>
        <div class="emptyActions">
          <el-button
            type="primary"
            :icon="IconBrowser"
            :loading="startingLogin"
            @click="loginActive ? openDirectLoginDialog() : handleQuickLogin()">
            {{ loginActive ? "继续登录" : "登录 Muse 账号" }}
          </el-button>
          <el-button :icon="IconCookie" @click="openImportDialog">导入 Cookie</el-button>
        </div>
      </div>

      <div v-else class="accountList">
        <article v-for="account in accounts" :key="account.id" class="accountCard" :class="{ disabled: !account.enabled }">
          <div class="accountTop">
            <div class="accountIdentity">
              <strong class="accountLabel">{{ account.label }}</strong>
              <el-tag size="small" :type="accountStatusType(account)" effect="plain">
                {{ accountStatusText(account) }}
              </el-tag>
              <el-tag v-if="account.busy" size="small" type="warning" effect="plain">生成中</el-tag>
              <span class="cookiePreview">{{ account.cookiesPreview }}（{{ account.cookieCount }} 项）</span>
            </div>
            <el-switch
              :modelValue="account.enabled"
              :loading="isAccountBusy(account.id, 'toggle')"
              aria-label="启用或禁用该 Muse 账号"
              @change="(value) => handleToggleEnabled(account, value === true)" />
          </div>

          <div class="accountMetaGrid">
            <div class="metaItem">
              <span class="metaLabel">有效期</span>
              <span class="metaValue" :class="expiryClass(account)">
                {{ formatExpiry(account) }}
                <small v-if="account.expiresAt" class="metaTag">
                  {{ account.expiresSource === "real" ? "实测" : "估算" }}
                </small>
              </span>
            </div>

            <div class="metaItem">
              <span class="metaLabel">套餐与周额度</span>
              <span v-if="account.quota" class="metaValue">
                <template v-if="account.quota.plan">{{ account.quota.plan }} · </template>
                <template v-if="account.quota.weeklyUsedPct != null">已用 {{ account.quota.weeklyUsedPct }}%</template>
                <template v-else>已查询</template>
                <small v-if="account.quota.weeklyReset" class="metaTag">{{ account.quota.weeklyReset }}</small>
              </span>
              <span v-else class="metaValue muted">未查询</span>
            </div>

            <div class="metaItem">
              <span class="metaLabel">代理</span>
              <span v-if="account.proxy" class="metaValue mono">
                {{ account.proxy.server }}
                <small v-if="account.proxy.username || account.proxy.hasPassword" class="metaTag">已认证</small>
              </span>
              <span v-else class="metaValue muted">直连</span>
            </div>

            <div class="metaItem">
              <span class="metaLabel">调用 / 失败</span>
              <span class="metaValue">
                {{ account.totalCalls }} 次 / {{ account.failCount }} 失败
                <small v-if="account.lastCheckedAt" class="metaTag">检测 {{ formatTime(account.lastCheckedAt) }}</small>
              </span>
            </div>
          </div>

          <div v-if="account.quota?.weeklyUsedPct != null" class="quotaBarWrap">
            <el-progress
              :percentage="Math.min(100, Math.max(0, account.quota.weeklyUsedPct))"
              :strokeWidth="6"
              :status="account.quota.weeklyUsedPct >= 95 ? 'exception' : account.quota.weeklyUsedPct >= 80 ? 'warning' : undefined"
              :showText="false" />
          </div>

          <p v-if="account.notes" class="accountNotes">备注：{{ account.notes }}</p>
          <el-alert v-if="account.lastError" :title="account.lastError" type="error" :closable="false" showIcon class="accountError" />

          <div class="accountActions">
            <el-button size="small" :icon="IconPlayerPlay" :loading="isAccountBusy(account.id, 'test')" @click="handleTestAccount(account)">
              测试
            </el-button>
            <el-button size="small" :icon="IconGauge" :loading="isAccountBusy(account.id, 'quota')" @click="handleQueryQuota(account)">
              查额度
            </el-button>
            <el-button size="small" :icon="IconActivity" :loading="isAccountBusy(account.id, 'keepalive')" @click="handleKeepaliveOne(account)">
              保活
            </el-button>
            <el-button
              size="small"
              :icon="IconBrowser"
              :disabled="loginActive"
              :loading="isAccountBusy(account.id, 'session')"
              @click="handleOpenAccountSession(account)">
              打开账号会话
            </el-button>
            <el-button
              size="small"
              :icon="IconBrowser"
              :disabled="loginActive"
              :loading="isAccountBusy(account.id, 'open')"
              @click="handleOpenAccountChrome(account)">
              重新登录
            </el-button>
            <el-button size="small" :icon="IconCookie" @click="openEditDialog(account, true)">更新 Cookie</el-button>
            <el-button size="small" :icon="IconNetwork" @click="openProxyDialog(account)">代理</el-button>
            <el-button size="small" :icon="IconEdit" @click="openEditDialog(account, false)">编辑</el-button>
            <el-button
              size="small"
              type="danger"
              plain
              :icon="IconTrash"
              :disabled="account.busy"
              :loading="isAccountBusy(account.id, 'delete')"
              @click="handleDeleteAccount(account)">
              删除
            </el-button>
          </div>
        </article>
      </div>
    </section>

    <section class="settingSection" aria-labelledby="museConfigTitle">
      <el-collapse v-model="configExpanded">
        <el-collapse-item name="runtime">
          <template #title>
            <span id="museConfigTitle" class="collapseTitle">运行与浏览器配置</span>
          </template>
          <div class="configForm">
            <div class="configRow">
              <label for="museChromiumPath">Chrome / Edge 路径（留空自动探测）</label>
              <el-input
                id="museChromiumPath"
                v-model="configDraft.chromiumPath"
                dir="ltr"
                clearable
                :placeholder="status?.chromium.path || '自动探测本机 Chrome / Edge 路径'" />
            </div>

            <div class="configGrid">
              <div class="configRow">
                <label for="museConcurrency">最大并发账号数</label>
                <el-input-number id="museConcurrency" v-model="configDraft.concurrency" :min="1" :max="16" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="museImageTimeout">生图超时（秒）</label>
                <el-input-number id="museImageTimeout" v-model="configDraft.imageTimeoutSec" :min="60" :max="1200" :step="30" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="museVideoTimeout">生视频超时（秒）</label>
                <el-input-number id="museVideoTimeout" v-model="configDraft.videoTimeoutSec" :min="60" :max="1800" :step="30" :precision="0" controlsPosition="right" size="small" />
              </div>
            </div>

            <div class="configSwitches">
              <div class="switchItem">
                <span>后台自动保活（每 15 分钟续签会话并唤醒 VM）</span>
                <el-switch v-model="configDraft.keepaliveEnabled" />
              </div>
              <div class="switchItem">
                <span>保活时包含已禁用的账号</span>
                <el-switch v-model="configDraft.keepaliveDisabledAccounts" :disabled="!configDraft.keepaliveEnabled" />
              </div>
            </div>

            <div class="configActions">
              <el-button type="primary" size="small" :loading="savingConfig" @click="handleSaveConfig">保存运行配置</el-button>
            </div>
          </div>
        </el-collapse-item>
      </el-collapse>
    </section>

    <!-- Muse 原生直登弹窗 -->
    <el-dialog
      v-model="directLoginVisible"
      :title="directLoginTitle"
      width="min(480px, calc(100vw - 32px))"
      alignCenter
      appendToBody
      :closeOnClickModal="false">
      <div class="directLoginBody">
        <div v-if="startingLogin || !activePrompt?.ready" class="directLoginLoading">
          <div class="loadingDots" aria-hidden="true" />
          <p class="loadingTitle">正在连接 Muse 登录页…</p>
          <p class="loadingDesc">{{ loginState?.message || "正在初始化安全浏览器会话并加载官方登录表单，请稍候几秒" }}</p>
        </div>

        <template v-else>
          <div class="directStepHeader">
            <h4 class="directStepHeading">{{ activePrompt.heading || "登录 Muse 账号" }}</h4>
            <p v-if="activePrompt.description" class="directStepDesc">{{ activePrompt.description }}</p>
          </div>

          <el-alert
            v-if="activePrompt.errorMessage"
            :title="activePrompt.errorMessage"
            type="error"
            :closable="false"
            showIcon />

          <el-alert
            v-if="activePrompt.hasCaptcha"
            title="网站请求完成安全验证。请确认网络环境正常，或在弹出的 Chrome 窗口中完成后点击「立即读取登录态」。"
            type="warning"
            :closable="false"
            showIcon />

          <div v-if="activePrompt.qrCodeDataUrl" class="directQrBox">
            <img :src="activePrompt.qrCodeDataUrl" alt="登录二维码" class="directQrImg" />
            <span class="directQrHint">请使用手机扫码确认登录，确认后系统将自动完成保存</span>
          </div>

          <div v-if="activePrompt.inputs.length" class="directInputs">
            <template v-for="item in activePrompt.inputs" :key="item.id">
              <el-checkbox v-if="item.kind === 'checkbox'" v-model="stepChecks[item.id]" class="directCheckbox">
                {{ item.label }}
              </el-checkbox>
              <div v-else class="fieldGroup">
                <label>{{ item.label }}</label>
                <el-input
                  v-model="stepValues[item.id]"
                  :type="item.kind === 'password' ? 'password' : item.kind === 'email' ? 'email' : item.kind === 'tel' ? 'tel' : 'text'"
                  :showPassword="item.kind === 'password'"
                  :autocomplete="item.kind === 'otp' ? 'one-time-code' : item.kind === 'password' ? 'current-password' : 'username'"
                  :maxlength="item.maxLength"
                  :placeholder="item.placeholder || item.label"
                  :disabled="stepSubmitting"
                  size="large"
                  clearable
                  @keyup.enter="handleSubmitPrimaryStep" />
              </div>
            </template>
          </div>

          <div v-if="activePrompt.actions.length" class="directActions">
            <el-button
              v-for="action in activePrompt.actions"
              :key="action.id"
              :type="action.primary ? 'primary' : 'default'"
              :size="action.primary ? 'large' : 'default'"
              :class="{ fullWidthAction: action.primary }"
              :loading="stepSubmitting && submittingActionId === action.id"
              :disabled="isActionDisabled(action)"
              @click="handleSubmitStep(action)">
              {{ action.label }}
            </el-button>
          </div>
        </template>

        <el-collapse v-model="loginOptionExpanded" class="directOptionCollapse">
          <el-collapse-item name="options">
            <template #title>
              <span class="directOptionTitle">可选：自定义账号名称或使用代理登录</span>
            </template>
            <div class="dialogForm">
              <div v-if="!loginDialogTarget" class="fieldGroup">
                <label>账号名称（可选）</label>
                <el-input v-model="loginForm.label" placeholder="例如：主号 / 备用号 1（留空自动编号）" clearable />
              </div>
              <div class="fieldGroup">
                <label>登录代理（可选）</label>
                <el-input
                  v-model="loginForm.proxyServer"
                  dir="ltr"
                  placeholder="例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080（留空直连）"
                  clearable />
              </div>
              <div v-if="loginForm.proxyServer.trim()" class="fieldGrid">
                <div class="fieldGroup">
                  <label>代理用户名（可选）</label>
                  <el-input v-model="loginForm.proxyUsername" dir="ltr" clearable />
                </div>
                <div class="fieldGroup">
                  <label>代理密码（可选）</label>
                  <el-input v-model="loginForm.proxyPassword" type="password" showPassword dir="ltr" clearable />
                </div>
              </div>
              <div class="directOptionActions">
                <el-button size="small" type="primary" plain :loading="startingLogin" @click="handleStartLogin">
                  应用并重新加载登录页
                </el-button>
              </div>
            </div>
          </el-collapse-item>
        </el-collapse>
      </div>
      <template #footer>
        <div class="proxyDialogFooter">
          <div>
            <el-button v-if="desktopVisible && loginActive" plain size="small" :icon="IconBrowser" @click="handleFocusChrome">
              前置 Chrome 窗口
            </el-button>
          </div>
          <div class="proxyDialogRight">
            <el-button v-if="loginActive" size="small" :loading="captureBusy" @click="handleCaptureNow">
              立即读取登录态
            </el-button>
            <el-button size="small" @click="handleCancelLogin">取消登录</el-button>
          </div>
        </div>
      </template>
    </el-dialog>

    <!-- 导入 Cookie 弹窗 -->
    <el-dialog
      v-model="importDialogVisible"
      title="导入 Muse Cookie"
      width="min(620px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <div class="modeSwitch">
          <el-radio-group v-model="importForm.batch" size="small">
            <el-radio-button :value="false">单条导入（字符串 / JSON）</el-radio-button>
            <el-radio-button :value="true">批量导入（多行）</el-radio-button>
          </el-radio-group>
        </div>

        <div class="fieldGroup">
          <label>{{ importForm.batch ? "默认标签前缀（可选）" : "账号名称（可选）" }}</label>
          <el-input v-model="importForm.label" :placeholder="importForm.batch ? '例如：批次A' : '例如：主号（留空自动编号）'" clearable />
        </div>

        <div class="fieldGroup">
          <label>Cookie 内容（必须包含 hatch_sess）</label>
          <el-input
            v-model="importForm.rawCookies"
            type="textarea"
            dir="ltr"
            :rows="6"
            :placeholder="importForm.batch
              ? '每行一条，支持：\n账号1 | hatch_sess=xxx; hatch_vml=yyy\n账号2 | hatch_sess=aaa; hatch_vml=bbb'
              : '支持浏览器 DevTools 复制的 Cookie 请求头字符串，或 Cookie-Editor 导出的 JSON 数组'" />
        </div>

        <div class="fieldGroup">
          <label>代理地址（可选，批量导入时应用到本批全部账号）</label>
          <el-input
            v-model="importForm.proxyServer"
            dir="ltr"
            placeholder="例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
            clearable />
        </div>

        <div class="fieldGroup">
          <label>备注（可选）</label>
          <el-input v-model="importForm.notes" placeholder="记录邮箱、套餐或用途" clearable />
        </div>
      </div>
      <template #footer>
        <el-button @click="importDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="importing" @click="handleImportSubmit">确认导入</el-button>
      </template>
    </el-dialog>

    <!-- 编辑账号 / 更新 Cookie 弹窗 -->
    <el-dialog
      v-model="editDialogVisible"
      :title="editCookieMode ? `更新 Cookie：${editForm.label}` : `编辑账号：${editForm.label}`"
      width="min(560px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <div class="fieldGroup">
          <label>账号名称</label>
          <el-input v-model="editForm.label" placeholder="请输入账号名称" />
        </div>
        <div class="fieldGroup">
          <label>备注</label>
          <el-input v-model="editForm.notes" placeholder="可选备注" clearable />
        </div>
        <div class="fieldGroup">
          <label>{{ editCookieMode ? "新 Cookie（粘贴后会覆盖旧 Cookie 并重置状态）" : "更新 Cookie（留空则不修改）" }}</label>
          <el-input
            v-model="editForm.rawCookies"
            type="textarea"
            dir="ltr"
            :rows="5"
            placeholder="粘贴包含 hatch_sess 的 Cookie 字符串或 Cookie-Editor JSON" />
        </div>
      </div>
      <template #footer>
        <el-button @click="editDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="savingEdit" @click="handleEditSubmit">保存</el-button>
      </template>
    </el-dialog>

    <!-- 单账号代理配置弹窗 -->
    <el-dialog
      v-model="proxyDialogVisible"
      :title="`代理配置：${proxyTarget?.label ?? ''}`"
      width="min(540px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <p class="dialogHint">
          支持 <code>http://</code>、<code>https://</code>、<code>socks5://</code>、<code>socks5h://</code>。保存后该账号的浏览器生成、额度查询、保活都会独立走此代理，互不影响。
        </p>
        <div class="fieldGroup">
          <label>代理地址</label>
          <el-input
            v-model="proxyForm.server"
            dir="ltr"
            placeholder="例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080（留空表示直连）"
            clearable />
        </div>
        <div class="fieldGrid">
          <div class="fieldGroup">
            <label>用户名（可选）</label>
            <el-input v-model="proxyForm.username" dir="ltr" clearable />
          </div>
          <div class="fieldGroup">
            <label>密码（可选）</label>
            <el-input
              v-model="proxyForm.password"
              type="password"
              showPassword
              dir="ltr"
              :placeholder="proxyForm.hasSavedPassword ? '留空保留已保存的密码' : '无密码可留空'"
              clearable />
          </div>
        </div>
        <el-alert
          v-if="proxyTestResult"
          :title="proxyTestResult.summary"
          :type="proxyTestResult.ok ? 'success' : 'error'"
          :closable="false"
          showIcon />
      </div>
      <template #footer>
        <div class="proxyDialogFooter">
          <el-button :loading="testingProxy" @click="handleTestProxy">测试连通性</el-button>
          <div class="proxyDialogRight">
            <el-button v-if="proxyTarget?.proxy" type="warning" plain :loading="savingProxy" @click="handleClearProxy">
              清除代理
            </el-button>
            <el-button @click="proxyDialogVisible = false">取消</el-button>
            <el-button type="primary" :loading="savingProxy" @click="handleSaveProxy">保存代理</el-button>
          </div>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import {
  IconActivity,
  IconBrowser,
  IconCookie,
  IconEdit,
  IconGauge,
  IconNetwork,
  IconPlayerPlay,
  IconRefresh,
  IconTrash,
} from "@tabler/icons-vue";
import {
  addMuseAccounts,
  cancelMuseLogin,
  captureMuseLoginNow,
  deleteMuseAccount,
  focusMuseLogin,
  getMuseLoginStatus,
  getMuseStatus,
  queryMuseAccountQuota,
  runMuseKeepalive,
  saveMuseConfig,
  startMuseLogin,
  submitMuseLoginStep,
  testMuseAccount,
  testMuseProxy,
  updateMuseAccount,
  type LoginPromptAction,
  type MuseConfig,
  type MuseInteractiveLoginState,
  type MusePublicAccount,
  type MuseStatusResponse,
} from "@/api/muse";

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });

const loading = ref(false);
const loadError = ref("");
const status = ref<MuseStatusResponse | null>(null);
const loginState = ref<MuseInteractiveLoginState | null>(null);
const loginNoticeVisible = ref(false);
const keepaliveBusy = ref(false);
const captureBusy = ref(false);
const savingConfig = ref(false);
const configExpanded = ref<string[]>([]);
const accountBusyMap = reactive<Record<string, string>>({});

const configDraft = reactive<MuseConfig>({
  chromiumPath: "",
  concurrency: 2,
  imageTimeoutSec: 300,
  videoTimeoutSec: 480,
  keepaliveEnabled: true,
  keepaliveDisabledAccounts: false,
});

// 原生直登弹窗
const directLoginVisible = ref(false);
const loginDialogTarget = ref<MusePublicAccount | null>(null);
const startingLogin = ref(false);
const stepSubmitting = ref(false);
const submittingActionId = ref("");
const loginOptionExpanded = ref<string[]>([]);
const stepValues = reactive<Record<string, string>>({});
const stepChecks = reactive<Record<string, boolean>>({});
let lastPromptSignature = "";
const loginForm = reactive({
  label: "",
  proxyServer: "",
  proxyUsername: "",
  proxyPassword: "",
});

// Cookie 导入弹窗
const importDialogVisible = ref(false);
const importing = ref(false);
const importForm = reactive({
  batch: false,
  label: "",
  rawCookies: "",
  proxyServer: "",
  notes: "",
});

// 编辑 / 更新 Cookie 弹窗
const editDialogVisible = ref(false);
const editCookieMode = ref(false);
const savingEdit = ref(false);
const editForm = reactive({
  id: "",
  label: "",
  notes: "",
  rawCookies: "",
});

// 代理配置弹窗
const proxyDialogVisible = ref(false);
const proxyTarget = ref<MusePublicAccount | null>(null);
const savingProxy = ref(false);
const testingProxy = ref(false);
const proxyTestResult = ref<{ ok: boolean; summary: string } | null>(null);
const proxyForm = reactive({
  server: "",
  username: "",
  password: "",
  hasSavedPassword: false,
});

let loginPollTimer: ReturnType<typeof setInterval> | null = null;

const accounts = computed(() => status.value?.accounts ?? []);
const stats = computed(() => status.value?.stats ?? null);
const loginActive = computed(() => loginState.value?.active === true);
const desktopVisible = computed(() => status.value?.desktop?.visible === true);
const activePrompt = computed(() => loginState.value?.prompt ?? null);

const directLoginTitle = computed(() => {
  if (loginState.value?.mode === "session") {
    const targetName = loginState.value?.label || loginDialogTarget.value?.label || "";
    return targetName ? `Muse 账号会话：${targetName}` : "Muse 账号会话";
  }
  if (loginState.value?.mode === "relogin" || loginDialogTarget.value) {
    const targetName = loginState.value?.label || loginDialogTarget.value?.label || "";
    return targetName ? `重新登录 Muse：${targetName}` : "重新登录 Muse 账号";
  }
  return "登录 Muse 账号";
});

const chromiumTagType = computed(() => {
  const source = status.value?.chromium.source;
  if (source === "configured" || source === "auto") return "success";
  return "danger";
});

const chromiumTagLabel = computed(() => {
  const info = status.value?.chromium;
  if (!info) return "检测浏览器中…";
  if (info.source === "missing") return "未检测到 Chrome / Edge";
  const exeName = info.path.split(/[\\/]/).pop() || "浏览器";
  return `${info.source === "configured" ? "已指定" : "已就绪"}: ${exeName}`;
});

const loginBannerClass = computed(() => {
  const s = loginState.value?.status;
  if (s === "success") return "isSuccess";
  if (s === "error") return "isError";
  return "isActive";
});

const loginBannerTitle = computed(() => {
  if (!loginState.value) return "";
  if (loginState.value.mode === "session") {
    return `Muse 账号会话${loginState.value.label ? `：${loginState.value.label}` : ""}`;
  }
  return loginState.value.mode === "relogin"
    ? `浏览器重新登录${loginState.value.label ? `：${loginState.value.label}` : ""}`
    : "浏览器登录新 Muse 账号";
});

const loginTagType = computed(() => {
  const s = loginState.value?.status;
  if (s === "success") return "success";
  if (s === "error") return "danger";
  if (s === "capturing") return "warning";
  return "primary";
});

const loginStatusLabel = computed(() => {
  const isSession = loginState.value?.mode === "session";
  const map: Record<string, string> = {
    idle: "空闲",
    waiting: isSession ? "会话已打开" : "等待登录中",
    capturing: isSession ? "同步凭证中" : "捕获凭证中",
    success: isSession ? "已同步" : "登录成功",
    cancelled: isSession ? "已关闭" : "已取消",
    error: isSession ? "窗口异常" : "登录异常",
  };
  return map[loginState.value?.status ?? "idle"] ?? "未知";
});

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败";
}

function isAccountBusy(id: string, action?: string) {
  const current = accountBusyMap[id];
  return action ? current === action : Boolean(current);
}

function accountStatusType(account: MusePublicAccount) {
  if (account.status === "ok") return "success";
  if (account.status === "error") return "danger";
  return "info";
}

function accountStatusText(account: MusePublicAccount) {
  if (account.status === "ok") return "正常";
  if (account.status === "error") return "异常";
  return "未检测";
}

function formatExpiry(account: MusePublicAccount) {
  if (!account.expiresAt) return "未知";
  const diffSec = account.expiresAt - Date.now() / 1000;
  if (diffSec <= 0) return "已过期";
  const hours = Math.floor(diffSec / 3600);
  if (hours >= 48) return `约 ${Math.floor(hours / 24)} 天`;
  if (hours >= 1) return `约 ${hours} 小时`;
  return `约 ${Math.max(1, Math.floor(diffSec / 60))} 分钟`;
}

function expiryClass(account: MusePublicAccount) {
  if (!account.expiresAt) return "muted";
  const diffSec = account.expiresAt - Date.now() / 1000;
  if (diffSec <= 0) return "textDanger";
  if (diffSec < 12 * 3600) return "textWarn";
  return "textOk";
}

function formatTime(epochSec: number) {
  if (!epochSec) return "-";
  const date = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function syncConfigDraft(config: MuseConfig) {
  configDraft.chromiumPath = config.chromiumPath;
  configDraft.concurrency = config.concurrency;
  configDraft.imageTimeoutSec = config.imageTimeoutSec;
  configDraft.videoTimeoutSec = config.videoTimeoutSec;
  configDraft.keepaliveEnabled = config.keepaliveEnabled;
  configDraft.keepaliveDisabledAccounts = config.keepaliveDisabledAccounts;
}

function resetStepDraft() {
  for (const key of Object.keys(stepValues)) delete stepValues[key];
  for (const key of Object.keys(stepChecks)) delete stepChecks[key];
  lastPromptSignature = "";
}

function syncPromptInputs(nextState: MuseInteractiveLoginState | null) {
  const prompt = nextState?.prompt;
  if (!prompt || !prompt.ready) return;
  const sig = `${prompt.pageUrl}|${prompt.heading}|${prompt.inputs.map(item => `${item.id}:${item.kind}:${item.label}`).join(",")}`;
  if (sig === lastPromptSignature) return;
  lastPromptSignature = sig;
  for (const key of Object.keys(stepValues)) delete stepValues[key];
  for (const key of Object.keys(stepChecks)) delete stepChecks[key];
  for (const item of prompt.inputs) {
    if (item.kind === "checkbox") {
      stepChecks[item.id] = Boolean(item.checked);
    } else {
      stepValues[item.id] = item.value ?? "";
    }
  }
}

function isActionDisabled(action: LoginPromptAction) {
  if (stepSubmitting.value || startingLogin.value) return true;
  if (!action.disabled) return false;
  if (/\d+\s*[sS秒]/.test(action.label)) return true;
  const hasInteractiveInputs = (activePrompt.value?.inputs.length ?? 0) > 0;
  if (
    hasInteractiveInputs
    && (action.primary || /继续|登录|下一步|确认|验证|获取验证码|发送验证码|continue|next|sign in|log in|verify/i.test(action.label))
  ) {
    return false;
  }
  return true;
}

function stopLoginPolling() {
  if (loginPollTimer) {
    clearInterval(loginPollTimer);
    loginPollTimer = null;
  }
}

function startLoginPolling() {
  stopLoginPolling();
  loginPollTimer = setInterval(async () => {
    try {
      const next = await getMuseLoginStatus();
      const prevStatus = loginState.value?.status;
      loginState.value = next;
      syncPromptInputs(next);
      if (!next.active) {
        stopLoginPolling();
        if (next.status === "success" && prevStatus !== "success") {
          directLoginVisible.value = false;
          loginNoticeVisible.value = true;
          resetStepDraft();
          ElMessage.success(next.message || "Muse 账号登录成功");
          await refreshStatus();
        } else if (next.status === "error" || next.status === "cancelled") {
          directLoginVisible.value = false;
          loginNoticeVisible.value = true;
          resetStepDraft();
        }
      }
    } catch {
      // 忽略单次轮询抖动
    }
  }, 1000);
}

async function refreshStatus() {
  loading.value = true;
  loadError.value = "";
  try {
    const data = await getMuseStatus();
    status.value = data;
    loginState.value = data.login;
    syncPromptInputs(data.login);
    syncConfigDraft(data.config);
    if (data.login.active) {
      loginNoticeVisible.value = true;
      startLoginPolling();
    } else {
      stopLoginPolling();
    }
  } catch (error) {
    loadError.value = errorMessage(error);
  } finally {
    loading.value = false;
  }
}

function openDirectLoginDialog() {
  directLoginVisible.value = true;
}

async function handleQuickLogin(target?: MusePublicAccount) {
  loginDialogTarget.value = target ?? null;
  loginForm.label = target ? target.label : "";
  loginForm.proxyServer = target?.proxy?.server ?? "";
  loginForm.proxyUsername = target?.proxy?.username ?? "";
  loginForm.proxyPassword = "";
  loginOptionExpanded.value = [];
  resetStepDraft();
  directLoginVisible.value = true;
  await handleStartLogin();
}

async function handleOpenAccountSession(account: MusePublicAccount) {
  accountBusyMap[account.id] = "session";
  loginDialogTarget.value = account;
  resetStepDraft();
  try {
    const state = await startMuseLogin({
      accountId: account.id,
      label: account.label,
      mode: "session",
    });
    loginState.value = state;
    syncPromptInputs(state);
    loginNoticeVisible.value = true;
    if (!desktopVisible.value) {
      directLoginVisible.value = true;
    }
    startLoginPolling();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleOpenAccountChrome(account: MusePublicAccount) {
  accountBusyMap[account.id] = "open";
  try {
    await handleQuickLogin(account);
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleFocusChrome() {
  try {
    await focusMuseLogin();
  } catch (error) {
    ElMessage.warning(errorMessage(error));
  }
}

async function handleStartLogin() {
  startingLogin.value = true;
  resetStepDraft();
  try {
    const proxy = loginForm.proxyServer.trim()
      ? {
          server: loginForm.proxyServer.trim(),
          username: loginForm.proxyUsername.trim() || undefined,
          password: loginForm.proxyPassword.trim() || undefined,
        }
      : undefined;
    const state = await startMuseLogin({
      label: loginForm.label.trim() || undefined,
      accountId: loginDialogTarget.value?.id,
      proxy,
    });
    loginState.value = state;
    syncPromptInputs(state);
    loginNoticeVisible.value = true;
    directLoginVisible.value = true;
    startLoginPolling();
  } catch (error) {
    directLoginVisible.value = false;
    ElMessage.error(errorMessage(error));
  } finally {
    startingLogin.value = false;
  }
}

async function handleSubmitStep(action?: LoginPromptAction) {
  if (stepSubmitting.value || !loginActive.value) return;
  const prompt = activePrompt.value;
  if (action?.primary && prompt) {
    const textInputs = prompt.inputs.filter(item => item.kind !== "checkbox");
    if (textInputs.length > 0 && textInputs.every(item => !(stepValues[item.id] ?? "").trim())) {
      ElMessage.warning(`请先填写${textInputs[0]?.label || "登录信息"}`);
      return;
    }
  }
  stepSubmitting.value = true;
  submittingActionId.value = action?.id ?? "";
  try {
    const values: Record<string, string> = {};
    const checks: Record<string, boolean> = {};
    for (const item of prompt?.inputs ?? []) {
      if (item.kind === "checkbox") checks[item.id] = Boolean(stepChecks[item.id]);
      else values[item.id] = stepValues[item.id] ?? "";
    }
    const next = await submitMuseLoginStep({
      values,
      checks,
      clickActionId: action?.id,
      clickLabel: action?.label,
      pressEnter: !action,
    });
    loginState.value = next;
    syncPromptInputs(next);
    if (!next.active) {
      stopLoginPolling();
      directLoginVisible.value = false;
      resetStepDraft();
      if (next.status === "success") {
        loginNoticeVisible.value = true;
        ElMessage.success(next.message || "Muse 账号登录成功");
        await refreshStatus();
      }
    }
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    stepSubmitting.value = false;
    submittingActionId.value = "";
  }
}

function handleSubmitPrimaryStep() {
  const primary = activePrompt.value?.actions.find(item => item.primary) ?? activePrompt.value?.actions[0];
  void handleSubmitStep(primary);
}

async function handleCaptureNow() {
  captureBusy.value = true;
  try {
    const state = await captureMuseLoginNow();
    loginState.value = state;
    if (state.status === "success") {
      stopLoginPolling();
      directLoginVisible.value = false;
      resetStepDraft();
      ElMessage.success(state.message || "已成功捕获 Muse 登录态");
      await refreshStatus();
    } else {
      ElMessage.warning(state.message || "暂未检测到有效登录态");
    }
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    captureBusy.value = false;
  }
}

async function handleCancelLogin() {
  try {
    const state = await cancelMuseLogin();
    loginState.value = state;
    stopLoginPolling();
    directLoginVisible.value = false;
    resetStepDraft();
    ElMessage.info("已取消 Muse 登录");
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

function openImportDialog() {
  importForm.batch = false;
  importForm.label = "";
  importForm.rawCookies = "";
  importForm.proxyServer = "";
  importForm.notes = "";
  importDialogVisible.value = true;
}

async function handleImportSubmit() {
  if (!importForm.rawCookies.trim()) {
    ElMessage.warning("请先粘贴 Cookie 内容");
    return;
  }
  importing.value = true;
  try {
    const result = await addMuseAccounts({
      rawCookies: importForm.rawCookies,
      label: importForm.label.trim() || undefined,
      notes: importForm.notes.trim() || undefined,
      proxy: importForm.proxyServer.trim() || undefined,
      batch: importForm.batch,
    });
    importDialogVisible.value = false;
    if (result.failed.length > 0) {
      ElMessage.warning(`成功导入 ${result.added.length} 个账号，${result.failed.length} 行格式异常已跳过`);
    } else {
      ElMessage.success(result.added.length > 1 ? `成功导入 ${result.added.length} 个 Muse 账号` : "Muse 账号已导入");
    }
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    importing.value = false;
  }
}

function openEditDialog(account: MusePublicAccount, cookieMode: boolean) {
  editCookieMode.value = cookieMode;
  editForm.id = account.id;
  editForm.label = account.label;
  editForm.notes = account.notes;
  editForm.rawCookies = "";
  editDialogVisible.value = true;
}

async function handleEditSubmit() {
  if (!editForm.label.trim()) {
    ElMessage.warning("账号名称不能为空");
    return;
  }
  if (editCookieMode.value && !editForm.rawCookies.trim()) {
    ElMessage.warning("请粘贴新的 Cookie 内容");
    return;
  }
  savingEdit.value = true;
  try {
    await updateMuseAccount({
      id: editForm.id,
      label: editForm.label.trim(),
      notes: editForm.notes.trim(),
      ...(editForm.rawCookies.trim() ? { rawCookies: editForm.rawCookies.trim() } : {}),
    });
    editDialogVisible.value = false;
    ElMessage.success(editForm.rawCookies.trim() ? "Cookie 与账号信息已更新" : "账号信息已保存");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingEdit.value = false;
  }
}

async function handleToggleEnabled(account: MusePublicAccount, enabled: boolean) {
  accountBusyMap[account.id] = "toggle";
  try {
    await updateMuseAccount({ id: account.id, enabled });
    account.enabled = enabled;
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleTestAccount(account: MusePublicAccount) {
  accountBusyMap[account.id] = "test";
  try {
    const result = await testMuseAccount(account.id);
    ElMessage.success(`${account.label}：${result.message}`);
  } catch (error) {
    ElMessage.error(`${account.label} 测试失败：${errorMessage(error)}`);
  } finally {
    delete accountBusyMap[account.id];
    await refreshStatus();
  }
}

async function handleQueryQuota(account: MusePublicAccount) {
  accountBusyMap[account.id] = "quota";
  try {
    const quota = await queryMuseAccountQuota(account.id);
    const summary = quota.weeklyUsedPct != null ? `周额度已用 ${quota.weeklyUsedPct}%` : "已更新额度信息";
    ElMessage.success(`${account.label}：${quota.plan ? `${quota.plan} · ` : ""}${summary}`);
  } catch (error) {
    ElMessage.error(`${account.label} 查额度失败：${errorMessage(error)}`);
  } finally {
    delete accountBusyMap[account.id];
    await refreshStatus();
  }
}

async function handleKeepaliveOne(account: MusePublicAccount) {
  accountBusyMap[account.id] = "keepalive";
  try {
    const res = await runMuseKeepalive({ accountId: account.id, wakeVm: true });
    const item = res.lastResults[0];
    if (item?.ok) ElMessage.success(`${account.label}：${item.reason || "保活成功"}`);
    else ElMessage.warning(`${account.label}：${item?.reason || "保活未通过"}`);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
    await refreshStatus();
  }
}

async function handleKeepaliveAll() {
  keepaliveBusy.value = true;
  try {
    const res = await runMuseKeepalive({ wakeVm: true });
    const okCount = res.lastResults.filter(item => item.ok && !item.skipped).length;
    const failCount = res.lastResults.filter(item => !item.ok).length;
    ElMessage.success(`保活完成：${okCount} 个正常${failCount ? `，${failCount} 个异常` : ""}`);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    keepaliveBusy.value = false;
    await refreshStatus();
  }
}

function openProxyDialog(account: MusePublicAccount) {
  proxyTarget.value = account;
  proxyForm.server = account.proxy?.server ?? "";
  proxyForm.username = account.proxy?.username ?? "";
  proxyForm.password = "";
  proxyForm.hasSavedPassword = account.proxy?.hasPassword ?? false;
  proxyTestResult.value = null;
  proxyDialogVisible.value = true;
}

async function handleTestProxy() {
  testingProxy.value = true;
  proxyTestResult.value = null;
  try {
    const proxy = proxyForm.server.trim()
      ? {
          server: proxyForm.server.trim(),
          username: proxyForm.username.trim() || undefined,
          password: proxyForm.password.trim() || undefined,
        }
      : null;
    const res = await testMuseProxy({
      proxy,
      accountId: proxyTarget.value?.id,
      keepProxyPassword: proxyForm.hasSavedPassword && !proxyForm.password.trim(),
    });
    const ipPart = res.egressIp ? `出口 IP: ${res.egressIp} · ` : "";
    proxyTestResult.value = {
      ok: res.ok,
      summary: `${ipPart}耗时 ${res.latencyMs}ms · ${res.message}`,
    };
  } catch (error) {
    proxyTestResult.value = { ok: false, summary: errorMessage(error) };
  } finally {
    testingProxy.value = false;
  }
}

async function handleSaveProxy() {
  if (!proxyTarget.value) return;
  savingProxy.value = true;
  try {
    const server = proxyForm.server.trim();
    if (!server) {
      await updateMuseAccount({ id: proxyTarget.value.id, clearProxy: true });
      ElMessage.success("已清除代理，恢复直连");
    } else {
      await updateMuseAccount({
        id: proxyTarget.value.id,
        proxy: {
          server,
          username: proxyForm.username.trim() || undefined,
          password: proxyForm.password.trim() || undefined,
        },
        keepProxyPassword: proxyForm.hasSavedPassword && !proxyForm.password.trim(),
      });
      ElMessage.success("账号代理已保存");
    }
    proxyDialogVisible.value = false;
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingProxy.value = false;
  }
}

async function handleClearProxy() {
  if (!proxyTarget.value) return;
  savingProxy.value = true;
  try {
    await updateMuseAccount({ id: proxyTarget.value.id, clearProxy: true });
    proxyDialogVisible.value = false;
    ElMessage.success("已清除该账号代理");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingProxy.value = false;
  }
}

async function handleDeleteAccount(account: MusePublicAccount) {
  try {
    await ElMessageBox.confirm(`确定删除 Muse 账号「${account.label}」吗？删除后需重新登录或导入 Cookie。`, "删除确认", {
      type: "warning",
      confirmButtonText: "删除",
      cancelButtonText: "取消",
    });
  } catch {
    return;
  }
  accountBusyMap[account.id] = "delete";
  try {
    await deleteMuseAccount(account.id);
    ElMessage.success("Muse 账号已删除");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleSaveConfig() {
  savingConfig.value = true;
  try {
    const saved = await saveMuseConfig({ ...configDraft });
    syncConfigDraft(saved);
    ElMessage.success("Muse 运行配置已保存");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingConfig.value = false;
  }
}

watch(
  () => props.visible,
  visible => {
    if (visible) void refreshStatus();
    else stopLoginPolling();
  },
);

onMounted(refreshStatus);
onBeforeUnmount(stopLoginPolling);
</script>

<style lang="scss" scoped>
.musePanel {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 0 4px 8px;

  .settingSection {
    min-width: 0;

    h3 {
      margin: 0;
      color: var(--el-text-color-primary);
      font-size: 14px;
      font-weight: 600;
    }

    .settingHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
    }

    .headerTitleGroup {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }

    .headerActions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;

      .el-button {
        margin-left: 0;
      }
    }

    .description {
      margin: 10px 0 0;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      line-height: 1.6;

      code {
        padding: 1px 5px;
        border-radius: 4px;
        background: var(--el-fill-color-light);
        font-size: 11px;
      }
    }
  }

  .statsBar {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(92px, 1fr));
    gap: 8px;
    margin-top: 12px;
  }

  .statCard {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--el-border-radius-base);
    background: var(--el-fill-color-blank);

    .statLabel {
      font-size: 11px;
      color: var(--el-text-color-secondary);
    }

    .statValue {
      font-size: 18px;
      line-height: 1.2;
      color: var(--el-text-color-primary);
    }

    &.ok .statValue {
      color: var(--el-color-success);
    }

    &.error .statValue {
      color: var(--el-color-danger);
    }

    &.warn .statValue {
      color: var(--el-color-warning);
    }
  }

  .loginBanner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    margin-top: 12px;
    padding: 12px 14px;
    border-radius: var(--el-border-radius-base);
    border: 1px solid var(--el-color-primary-light-5);
    background: var(--el-color-primary-light-9);

    &.isSuccess {
      border-color: var(--el-color-success-light-5);
      background: var(--el-color-success-light-9);
    }

    &.isError {
      border-color: var(--el-color-danger-light-5);
      background: var(--el-color-danger-light-9);
    }

    .loginBannerBody {
      min-width: 0;
      flex: 1;
    }

    .loginBannerTitle {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      color: var(--el-text-color-primary);
    }

    .loginBannerMessage {
      margin: 4px 0 0;
      font-size: 12px;
      color: var(--el-text-color-regular);
      line-height: 1.5;
    }

    .loginBannerUrl {
      margin: 4px 0 0;
      font-size: 11px;
      color: var(--el-text-color-secondary);
      word-break: break-all;

      code {
        padding: 1px 4px;
        border-radius: 4px;
        background: var(--el-fill-color-light);
      }
    }

    .loginBannerActions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;

      .el-button {
        margin-left: 0;
      }
    }
  }

  .panelAlert {
    margin-top: 12px;
  }

  .keepaliveHint {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }

  .emptyBox {
    margin-top: 12px;
    padding: 28px 20px;
    border: 1px dashed var(--el-border-color);
    border-radius: var(--el-border-radius-base);
    text-align: center;
    background: var(--el-fill-color-lighter);

    .emptyTitle {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      color: var(--el-text-color-primary);
    }

    .emptyDesc {
      margin: 6px auto 16px;
      max-width: 460px;
      font-size: 12px;
      color: var(--el-text-color-secondary);
      line-height: 1.6;
    }

    .emptyActions {
      display: flex;
      justify-content: center;
      gap: 8px;
    }
  }

  .accountList {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin-top: 12px;
  }

  .accountCard {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--el-border-radius-base);
    background: var(--el-fill-color-blank);

    &.disabled {
      opacity: 0.72;
    }

    .accountTop {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .accountIdentity {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      min-width: 0;
    }

    .accountLabel {
      font-size: 14px;
      color: var(--el-text-color-primary);
    }

    .cookiePreview {
      font-size: 11px;
      color: var(--el-text-color-secondary);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    .accountMetaGrid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 8px 14px;
      padding: 8px 10px;
      border-radius: var(--el-border-radius-small);
      background: var(--el-fill-color-lighter);
    }

    .metaItem {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;

      .metaLabel {
        font-size: 11px;
        color: var(--el-text-color-secondary);
      }

      .metaValue {
        font-size: 12px;
        color: var(--el-text-color-primary);
        overflow-wrap: anywhere;

        &.muted {
          color: var(--el-text-color-secondary);
        }

        &.mono {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        }

        &.textOk {
          color: var(--el-color-success);
        }

        &.textWarn {
          color: var(--el-color-warning);
        }

        &.textDanger {
          color: var(--el-color-danger);
        }
      }

      .metaTag {
        margin-left: 4px;
        padding: 0 4px;
        border-radius: 3px;
        background: var(--el-fill-color);
        color: var(--el-text-color-secondary);
        font-size: 10px;
      }
    }

    .quotaBarWrap {
      padding: 0 2px;
    }

    .accountNotes {
      margin: 0;
      font-size: 12px;
      color: var(--el-text-color-secondary);
    }

    .accountError {
      margin-top: 2px;
    }

    .accountActions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;

      .el-button {
        margin-left: 0;
      }
    }
  }

  .collapseTitle {
    font-size: 13px;
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .configForm {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding-top: 6px;
  }

  .configGrid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 12px;
  }

  .configRow {
    display: flex;
    flex-direction: column;
    gap: 6px;

    label {
      font-size: 12px;
      color: var(--el-text-color-regular);
    }
  }

  .configSwitches {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .switchItem {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 12px;
    color: var(--el-text-color-regular);
  }

  .configActions {
    display: flex;
    justify-content: flex-end;
  }
}

.directLoginBody {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.directLoginLoading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 28px 16px;
  text-align: center;

  .loadingDots {
    width: 28px;
    height: 28px;
    border: 3px solid var(--el-border-color);
    border-top-color: var(--el-color-primary);
    border-radius: 50%;
    animation: museSpin 0.85s linear infinite;
  }

  .loadingTitle {
    margin: 4px 0 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .loadingDesc {
    margin: 0;
    max-width: 360px;
    font-size: 12px;
    color: var(--el-text-color-secondary);
    line-height: 1.6;
  }
}

@keyframes museSpin {
  to {
    transform: rotate(360deg);
  }
}

.directStepHeader {
  display: flex;
  flex-direction: column;
  gap: 4px;

  .directStepHeading {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .directStepDesc {
    margin: 0;
    font-size: 12px;
    color: var(--el-text-color-secondary);
    line-height: 1.55;
  }
}

.directQrBox {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 16px;
  border-radius: var(--el-border-radius-base);
  border: 1px solid var(--el-border-color-lighter);
  background: var(--el-fill-color-lighter);

  .directQrImg {
    width: 196px;
    height: 196px;
    padding: 8px;
    border-radius: 8px;
    background: #ffffff;
    object-fit: contain;
  }

  .directQrHint {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }
}

.directInputs {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.directCheckbox {
  height: auto;
  white-space: normal;
  line-height: 1.5;
}

.directActions {
  display: flex;
  flex-direction: column;
  gap: 8px;

  .el-button {
    margin-left: 0;
  }

  .fullWidthAction {
    width: 100%;
  }
}

.directOptionCollapse {
  margin-top: 4px;

  .directOptionTitle {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }

  .directOptionActions {
    display: flex;
    justify-content: flex-end;
  }
}

.dialogForm {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.dialogHint {
  margin: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.6;

  code {
    padding: 1px 4px;
    border-radius: 4px;
    background: var(--el-fill-color-light);
    font-size: 11px;
  }
}

.modeSwitch {
  display: flex;
  justify-content: flex-start;
}

.fieldGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.fieldGroup {
  display: flex;
  flex-direction: column;
  gap: 6px;

  label {
    font-size: 12px;
    color: var(--el-text-color-regular);
  }
}

.proxyDialogFooter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;

  .proxyDialogRight {
    display: flex;
    align-items: center;
    gap: 8px;

    .el-button {
      margin-left: 0;
    }
  }
}
</style>
