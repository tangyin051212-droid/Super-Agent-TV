<template>
  <div class="doubaoPanel">
    <section class="settingSection" aria-labelledby="doubaoOverviewTitle">
      <div class="settingHeader">
        <div class="headerTitleGroup">
          <h3 id="doubaoOverviewTitle">豆包 / Dola 账号池</h3>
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
            :loading="startingSession"
            @click="sessionActive ? openDirectLoginDialog() : openSessionDialog()">
            {{ sessionActive ? "继续登录" : "登录豆包 / Dola 账号" }}
          </el-button>
          <el-button size="small" :icon="IconCookie" @click="openImportDialog">导入 Cookie</el-button>
          <el-button text size="small" :icon="IconRefresh" :loading="loading" @click="refreshStatus">刷新</el-button>
        </div>
      </div>

      <p class="description">
        画布已内置 <strong>豆包（<code>doubao.com</code>）</strong> 与国际版 <strong>Dola（<code>dola.com</code>）</strong> 双平台生图、生视频引擎，登录或重新校验时自动识别订阅档位与实时余额。图片池与视频池独立实行
        <strong>A / B / C 三级分级调度</strong>（免费可用模型严格按 <code>免费号 A → 免费号 B → 付费号 A → 付费号 B</code> 派单，C 级当日彻底排除并于次日北京时间 00:00 自动重置回 A 级），生成遇限额或失败时自动向你提醒并切号继续任务。
      </p>

      <div v-if="stats" class="statsBar">
        <div class="statCard">
          <span class="statLabel">总账号（豆包 / Dola）</span>
          <strong class="statValue">
            {{ stats.total }}
            <small class="statSub">{{ stats.doubaoCount }} / {{ stats.dolaCount }} · VIP {{ stats.vipCount }}</small>
          </strong>
        </div>
        <div class="statCard ok">
          <span class="statLabel">健康可用</span>
          <strong class="statValue">{{ stats.healthy }}</strong>
        </div>
        <div class="statCard">
          <span class="statLabel">图片池 A / B / C</span>
          <strong class="statValue tierStats">
            <span class="tierA">{{ stats.imageTierA }}</span>
            <span class="tierSep">/</span>
            <span class="tierB">{{ stats.imageTierB }}</span>
            <span class="tierSep">/</span>
            <span class="tierC">{{ stats.imageTierC }}</span>
          </strong>
        </div>
        <div class="statCard">
          <span class="statLabel">视频池 A / B / C</span>
          <strong class="statValue tierStats">
            <span class="tierA">{{ stats.videoTierA }}</span>
            <span class="tierSep">/</span>
            <span class="tierB">{{ stats.videoTierB }}</span>
            <span class="tierSep">/</span>
            <span class="tierC">{{ stats.videoTierC }}</span>
          </strong>
        </div>
        <div class="statCard error">
          <span class="statLabel">需验证 / 失效</span>
          <strong class="statValue">{{ stats.captcha + stats.loggedOut }}</strong>
        </div>
        <div class="statCard">
          <span class="statLabel">执行中</span>
          <strong class="statValue">{{ stats.busy }}</strong>
        </div>
      </div>

      <div v-if="sessionState && (sessionState.active || sessionNoticeVisible)" class="sessionBanner" :class="sessionBannerClass">
        <div class="sessionBannerBody">
          <div class="sessionBannerTitle">
            <span>{{ sessionBannerTitle }}</span>
            <el-tag size="small" :type="sessionTagType" effect="plain">{{ sessionStatusLabel }}</el-tag>
          </div>
          <p class="sessionBannerMessage">{{ sessionState.message }}</p>
        </div>
        <div class="sessionBannerActions">
          <el-button
            v-if="sessionState.active && (sessionState.mode !== 'verify' || !desktopVisible)"
            type="primary"
            size="small"
            :icon="IconBrowser"
            @click="openDirectLoginDialog">
            继续填写登录
          </el-button>
          <el-button v-if="sessionState.active && desktopVisible" type="primary" plain size="small" @click="handleFocusChrome">
            前置 Chrome 窗口
          </el-button>
          <el-button v-if="sessionState.active" size="small" :loading="captureBusy" @click="handleCaptureNow">
            {{ sessionState.mode === "verify" ? "已完成，同步并关闭" : "立即读取登录态" }}
          </el-button>
          <el-button v-if="sessionState.active" size="small" @click="handleCancelSession">
            {{ sessionState.mode === "verify" ? "关闭会话" : "取消登录" }}
          </el-button>
          <el-button v-else text size="small" @click="sessionNoticeVisible = false">关闭</el-button>
        </div>
      </div>

      <el-alert v-if="loadError" :title="loadError" type="error" :closable="false" showIcon class="panelAlert" />
    </section>

    <section class="settingSection" aria-labelledby="doubaoAccountsTitle">
      <div class="settingHeader">
        <h3 id="doubaoAccountsTitle">已配置账号（{{ accounts.length }}）</h3>
      </div>

      <div v-if="!loading && !accounts.length" class="emptyBox">
        <p class="emptyTitle">暂未添加豆包 / Dola 账号</p>
        <p class="emptyDesc">
          点击「登录豆包 / Dola 账号」直接在当前页面扫码或通过手机号登录 <code>doubao.com</code> / <code>dola.com</code>，成功后将自动读取完整 Cookie 并保存账号。
        </p>
        <div class="emptyActions">
          <el-button
            type="primary"
            :icon="IconBrowser"
            :loading="startingSession"
            @click="sessionActive ? openDirectLoginDialog() : openSessionDialog()">
            {{ sessionActive ? "继续登录" : "登录豆包 / Dola 账号" }}
          </el-button>
          <el-button :icon="IconCookie" @click="openImportDialog">导入 Cookie</el-button>
        </div>
      </div>

      <div v-else class="accountList">
        <article v-for="account in accounts" :key="account.id" class="accountCard" :class="{ disabled: !account.enabled }">
          <div class="accountTop">
            <div class="accountIdentity">
              <strong class="accountLabel">{{ account.label }}</strong>
              <el-tag size="small" :type="account.platform === 'dola' ? 'warning' : 'primary'" effect="plain">
                {{ account.platform === "dola" ? "Dola" : "豆包" }}
              </el-tag>
              <el-tag size="small" :type="healthTagType(account)" effect="plain">
                {{ healthTagText(account) }}
              </el-tag>
              <span class="subscriptionBadge" :class="subscriptionTierClass(account)">
                {{ subscriptionTierLabel(account) }}
              </span>
              <span v-if="account.officialQuotaRemaining !== null" class="quotaBalanceTag">
                剩余 {{ formatNumber(account.officialQuotaRemaining) }} 点
              </span>
              <el-tag v-if="account.busy" size="small" type="warning" effect="plain">生成中</el-tag>
              <span class="cookiePreview">{{ account.cookiesPreview }}（{{ account.cookieCount }} 项）</span>
            </div>
            <el-switch
              :modelValue="account.enabled"
              :loading="isAccountBusy(account.id, 'toggle')"
              aria-label="启用或禁用该豆包/Dola账号"
              @change="(value) => handleToggleEnabled(account, value === true)" />
          </div>

          <div class="poolStatusBar">
            <div class="poolChip">
              <span class="poolName">图片池</span>
              <el-tooltip
                :disabled="account.imagePool.tier !== 'C' || !account.imagePool.exhaustedReason"
                :content="account.imagePool.exhaustedReason || '今日图片额度已耗尽，次日北京时间 00:00 自动重置回 A 级'"
                placement="top">
                <el-tag size="small" :type="poolTierTagType(account.imagePool.tier)" effect="light">
                  {{ poolTierLabel(account.imagePool.tier) }}
                </el-tag>
              </el-tooltip>
              <span class="poolDetail">
                今日 {{ formatPoints(account.imagePool.usedPoints) }}/{{ account.imagePool.bPointThreshold }} 点 ·
                {{ account.imagePool.usedCount }}/{{ account.imagePool.bCountThreshold }} 次
              </span>
            </div>

            <div class="poolChip">
              <span class="poolName">视频池</span>
              <el-tooltip
                :disabled="account.videoPool.tier !== 'C' || !account.videoPool.exhaustedReason"
                :content="account.videoPool.exhaustedReason || '今日视频额度已耗尽，次日北京时间 00:00 自动重置回 A 级'"
                placement="top">
                <el-tag size="small" :type="poolTierTagType(account.videoPool.tier)" effect="light">
                  {{ poolTierLabel(account.videoPool.tier) }}
                </el-tag>
              </el-tooltip>
              <span class="poolDetail">
                今日 {{ formatPoints(account.videoPool.usedPoints) }}/{{ account.videoPool.bPointThreshold }} 点 ·
                {{ account.videoPool.usedCount }}/{{ account.videoPool.bCountThreshold }} 次
              </span>
            </div>
          </div>

          <div class="accountMetaGrid">
            <div class="metaItem subscriptionItem">
              <span class="metaLabel">订阅档位（自动识别）</span>
              <span class="metaValue">
                <el-button
                  size="small"
                  :icon="IconRefresh"
                  :loading="isAccountBusy(account.id, 'test')"
                  @click="handleTestAccount(account)">
                  重新校验
                </el-button>
                <small class="metaTag">
                  {{ account.subscriptionDetectedAt ? `校验于 ${formatTime(account.subscriptionDetectedAt)}` : "登录后自动识别" }}
                </small>
              </span>
            </div>

            <div class="metaItem">
              <span class="metaLabel">调度权重 / 今日调用</span>
              <span class="metaValue">
                权重 {{ account.weight }} · 今日 {{ account.dailyUsed }} 次
                <small class="metaTag">累计 {{ account.totalCalls }}</small>
              </span>
            </div>

            <div class="metaItem">
              <span class="metaLabel">代理出口</span>
              <span v-if="account.proxy" class="metaValue mono">
                {{ account.proxy.server }}
                <small v-if="account.proxy.username || account.proxy.hasPassword" class="metaTag">已认证</small>
              </span>
              <span v-else class="metaValue muted">直连</span>
            </div>

            <div class="metaItem">
              <span class="metaLabel">最近检测</span>
              <span class="metaValue">
                <template v-if="account.lastCheckedAt">{{ formatTime(account.lastCheckedAt) }}</template>
                <span v-else class="muted">未检测</span>
                <small v-if="account.consecutiveFailures > 0" class="metaTag">连续失败 {{ account.consecutiveFailures }}</small>
              </span>
            </div>
          </div>

          <p v-if="account.notes" class="accountNotes">备注：{{ account.notes }}</p>
          <el-alert v-if="account.lastError" :title="account.lastError" type="error" :closable="false" showIcon class="accountError" />

          <div class="accountActions">
            <el-button
              v-if="account.health === 'captcha'"
              size="small"
              type="warning"
              plain
              :icon="IconShieldCheck"
              :disabled="sessionActive"
              :loading="isAccountBusy(account.id, 'open')"
              @click="handleOpenAccountChrome(account, 'verify')">
              过验证
            </el-button>
            <el-button
              size="small"
              :icon="IconBrowser"
              :disabled="sessionActive"
              :loading="isAccountBusy(account.id, 'open')"
              @click="handleOpenAccountChrome(account, account.health === 'logged_out' ? 'relogin' : 'verify')">
              {{ account.health === "logged_out" ? "重新登录" : "打开账号会话" }}
            </el-button>
            <el-button
              v-if="needsPoolOrHealthReset(account)"
              size="small"
              :icon="IconRotateClockwise"
              :loading="isAccountBusy(account.id, 'reset')"
              @click="handleClearCooldown(account)">
              恢复 A 级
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

    <section class="settingSection" aria-labelledby="doubaoConfigTitle">
      <el-collapse v-model="configExpanded">
        <el-collapse-item name="runtime">
          <template #title>
            <span id="doubaoConfigTitle" class="collapseTitle">运行与调度配置</span>
          </template>
          <div class="configForm">
            <div class="configRow">
              <label for="doubaoChromiumPath">Chrome / Edge 路径（留空自动探测）</label>
              <el-input
                id="doubaoChromiumPath"
                v-model="configDraft.chromiumPath"
                dir="ltr"
                clearable
                :placeholder="status?.chromium.path || '自动探测本机 Chrome / Edge 路径'" />
            </div>

            <div class="configGrid">
              <div class="configRow">
                <label for="doubaoConcurrency">最大并发账号数</label>
                <el-input-number id="doubaoConcurrency" v-model="configDraft.concurrency" :min="1" :max="16" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="doubaoImageTimeout">生图超时（秒）</label>
                <el-input-number id="doubaoImageTimeout" v-model="configDraft.imageTimeoutSec" :min="60" :max="1200" :step="30" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="doubaoVideoTimeout">生视频超时（秒）</label>
                <el-input-number id="doubaoVideoTimeout" v-model="configDraft.videoTimeoutSec" :min="120" :max="1800" :step="30" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="doubaoPreferPlatform">优先调度平台</label>
                <el-select id="doubaoPreferPlatform" v-model="configDraft.preferPlatform" size="small">
                  <el-option value="auto" label="自动混合轮换" />
                  <el-option value="doubao" label="优先豆包 (doubao.com)" />
                  <el-option value="dola" label="优先 Dola (dola.com)" />
                </el-select>
              </div>
            </div>

            <div class="configActions">
              <el-button type="primary" size="small" :loading="savingConfig" @click="handleSaveConfig">保存运行配置</el-button>
            </div>
          </div>
        </el-collapse-item>
      </el-collapse>
    </section>

    <!-- 登录前平台与代理配置弹窗 -->
    <el-dialog
      v-model="sessionDialogVisible"
      :title="sessionDialogTitle"
      width="min(500px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <p class="dialogHint">
          <template v-if="sessionDialogMode === 'verify'">
            将在隔离会话中加载该账号并同步最新状态。完成操作后点击「已完成，同步并关闭」即可。
          </template>
          <template v-else>
            选择平台后点击「开始登录」，即可直接在页面中通过手机号验证码或手机扫码登录 <code>{{ sessionForm.platform === "dola" ? "dola.com" : "doubao.com" }}</code>，登录成功后自动读取完整 Cookie 并保存账号。
          </template>
        </p>

        <div v-if="!sessionDialogTarget" class="fieldGroup">
          <label>账号平台</label>
          <el-radio-group v-model="sessionForm.platform" size="small">
            <el-radio-button value="doubao">豆包 (doubao.com)</el-radio-button>
            <el-radio-button value="dola">Dola 国际版 (dola.com)</el-radio-button>
          </el-radio-group>
        </div>

        <div v-if="!sessionDialogTarget" class="fieldGroup">
          <label>账号名称（可选）</label>
          <el-input v-model="sessionForm.label" placeholder="例如：豆包主号 / Dola 备用号（留空自动编号）" clearable />
        </div>

        <div class="fieldGroup">
          <label>代理地址（可选，Dola 建议配置海外代理）</label>
          <el-input
            v-model="sessionForm.proxyServer"
            dir="ltr"
            placeholder="例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080（留空直连）"
            clearable />
        </div>
        <div v-if="sessionForm.proxyServer.trim()" class="fieldGrid">
          <div class="fieldGroup">
            <label>代理用户名（可选）</label>
            <el-input v-model="sessionForm.proxyUsername" dir="ltr" clearable />
          </div>
          <div class="fieldGroup">
            <label>代理密码（可选）</label>
            <el-input v-model="sessionForm.proxyPassword" type="password" showPassword dir="ltr" clearable />
          </div>
        </div>
      </div>
      <template #footer>
        <el-button @click="sessionDialogVisible = false">取消</el-button>
        <el-button type="primary" :icon="IconBrowser" :loading="startingSession" @click="handleStartSession">
          开始登录
        </el-button>
      </template>
    </el-dialog>

    <!-- 豆包 / Dola 原生直登与扫码弹窗 -->
    <el-dialog
      v-model="directLoginVisible"
      :title="sessionBannerTitle || '登录豆包 / Dola 账号'"
      width="min(480px, calc(100vw - 32px))"
      alignCenter
      appendToBody
      :closeOnClickModal="false">
      <div class="directLoginBody">
        <div v-if="startingSession || !activePrompt?.ready" class="directLoginLoading">
          <div class="loadingDots" aria-hidden="true" />
          <p class="loadingTitle">正在加载 {{ sessionState?.platform === "dola" ? "Dola" : "豆包" }} 登录表单…</p>
          <p class="loadingDesc">{{ sessionState?.message || "正在初始化安全浏览器并打开官方登录界面，请稍候几秒" }}</p>
        </div>

        <template v-else>
          <div class="directStepHeader">
            <h4 class="directStepHeading">{{ activePrompt.heading || "登录账号" }}</h4>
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
            title="页面触发了安全验证。若桌面上已弹出 Chrome 窗口，请点击下方「前置 Chrome 窗口」完成验证。"
            type="warning"
            :closable="false"
            showIcon />

          <div v-if="activePrompt.qrCodeDataUrl" class="directQrBox">
            <img :src="activePrompt.qrCodeDataUrl" alt="登录二维码" class="directQrImg" />
            <span class="directQrHint">请使用豆包 / 飞书 App 扫码确认登录，确认后将自动保存账号</span>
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
      </div>
      <template #footer>
        <div class="proxyDialogFooter">
          <div>
            <el-button v-if="desktopVisible && sessionActive" plain size="small" :icon="IconBrowser" @click="handleFocusChrome">
              前置 Chrome 窗口
            </el-button>
          </div>
          <div class="proxyDialogRight">
            <el-button v-if="sessionActive" size="small" :loading="captureBusy" @click="handleCaptureNow">
              {{ sessionState?.mode === "verify" ? "已完成，同步并关闭" : "立即读取登录态" }}
            </el-button>
            <el-button size="small" @click="handleCancelSession">取消登录</el-button>
          </div>
        </div>
      </template>
    </el-dialog>

    <!-- 导入 Cookie 弹窗 -->
    <el-dialog
      v-model="importDialogVisible"
      title="导入豆包 / Dola Cookie"
      width="min(620px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <div class="modeRow">
          <el-radio-group v-model="importForm.platform" size="small">
            <el-radio-button value="doubao">豆包 (doubao.com)</el-radio-button>
            <el-radio-button value="dola">Dola (dola.com)</el-radio-button>
          </el-radio-group>
          <el-radio-group v-model="importForm.batch" size="small">
            <el-radio-button :value="false">单条导入</el-radio-button>
            <el-radio-button :value="true">批量导入（多行）</el-radio-button>
          </el-radio-group>
        </div>

        <div class="fieldGroup">
          <label>{{ importForm.batch ? "默认标签前缀（可选）" : "账号名称（可选）" }}</label>
          <el-input v-model="importForm.label" :placeholder="importForm.batch ? '例如：批次A' : '例如：豆包主号（留空自动编号）'" clearable />
        </div>

        <div class="fieldGroup">
          <label>Cookie 内容（需包含 sessionid 或 sid_guard）</label>
          <el-input
            v-model="importForm.rawCookies"
            type="textarea"
            dir="ltr"
            :rows="6"
            :placeholder="importForm.batch
              ? '每行一条，支持：\n豆包1 | sessionid=xxx; sid_guard=yyy\n豆包2 | sessionid=aaa; sid_guard=bbb'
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
          <el-input v-model="importForm.notes" placeholder="记录手机号后四位、会员等级或用途" clearable />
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
        <div class="fieldGrid">
          <div class="fieldGroup">
            <label>账号名称</label>
            <el-input v-model="editForm.label" placeholder="请输入账号名称" />
          </div>
          <div class="fieldGroup">
            <label>轮换权重（1–20，越大越优先）</label>
            <el-input-number v-model="editForm.weight" :min="1" :max="20" :precision="0" controlsPosition="right" />
          </div>
        </div>
        <div class="fieldGroup">
          <label>备注</label>
          <el-input v-model="editForm.notes" placeholder="可选备注" clearable />
        </div>
        <div class="fieldGroup">
          <label>{{ editCookieMode ? "新 Cookie（粘贴后会覆盖旧 Cookie 并重置冷却状态）" : "更新 Cookie（留空则不修改）" }}</label>
          <el-input
            v-model="editForm.rawCookies"
            type="textarea"
            dir="ltr"
            :rows="5"
            placeholder="粘贴包含 sessionid / sid_guard 的 Cookie 字符串或 Cookie-Editor JSON" />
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
          支持 <code>http://</code>、<code>https://</code>、<code>socks5://</code>、<code>socks5h://</code>。保存后该账号的浏览器生成、健康检测、登录窗口都会独立走此代理。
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
  IconBrowser,
  IconCookie,
  IconEdit,
  IconNetwork,
  IconRefresh,
  IconRotateClockwise,
  IconShieldCheck,
  IconTrash,
} from "@tabler/icons-vue";
import type { LoginPromptAction } from "@/api/muse";
import {
  addDoubaoAccounts,
  cancelDoubaoSession,
  captureDoubaoSessionNow,
  clearDoubaoAccountCooldown,
  deleteDoubaoAccount,
  focusDoubaoSession,
  getDoubaoSessionStatus,
  getDoubaoStatus,
  saveDoubaoConfig,
  startDoubaoSession,
  submitDoubaoLoginStep,
  testDoubaoAccount,
  testDoubaoProxy,
  updateDoubaoAccount,
  type DoubaoConfig,
  type DoubaoInteractiveSessionState,
  type DoubaoPlatform,
  type DoubaoPublicAccount,
  type DoubaoQuotaTier,
  type DoubaoStatusResponse,
} from "@/api/doubao";

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });

const loading = ref(false);
const loadError = ref("");
const status = ref<DoubaoStatusResponse | null>(null);
const sessionState = ref<DoubaoInteractiveSessionState | null>(null);
const sessionNoticeVisible = ref(false);
const captureBusy = ref(false);
const savingConfig = ref(false);
const configExpanded = ref<string[]>([]);
const accountBusyMap = reactive<Record<string, string>>({});

const configDraft = reactive<DoubaoConfig>({
  chromiumPath: "",
  concurrency: 2,
  imageTimeoutSec: 240,
  videoTimeoutSec: 600,
  preferPlatform: "auto",
});

// 登录 / 过验证弹窗 + 原生直登弹窗
const sessionDialogVisible = ref(false);
const directLoginVisible = ref(false);
const sessionDialogTarget = ref<DoubaoPublicAccount | null>(null);
const sessionDialogMode = ref<"add" | "relogin" | "verify">("add");
const startingSession = ref(false);
const stepSubmitting = ref(false);
const submittingActionId = ref("");
const stepValues = reactive<Record<string, string>>({});
const stepChecks = reactive<Record<string, boolean>>({});
let lastPromptSignature = "";
const sessionForm = reactive({
  platform: "doubao" as DoubaoPlatform,
  label: "",
  proxyServer: "",
  proxyUsername: "",
  proxyPassword: "",
});

// 导入 Cookie 弹窗
const importDialogVisible = ref(false);
const importing = ref(false);
const importForm = reactive({
  platform: "doubao" as DoubaoPlatform,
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
  weight: 1,
  notes: "",
  rawCookies: "",
});

// 代理配置弹窗
const proxyDialogVisible = ref(false);
const proxyTarget = ref<DoubaoPublicAccount | null>(null);
const savingProxy = ref(false);
const testingProxy = ref(false);
const proxyTestResult = ref<{ ok: boolean; summary: string } | null>(null);
const proxyForm = reactive({
  server: "",
  username: "",
  password: "",
  hasSavedPassword: false,
});

let sessionPollTimer: ReturnType<typeof setInterval> | null = null;

const accounts = computed(() => status.value?.accounts ?? []);
const stats = computed(() => status.value?.stats ?? null);
const sessionActive = computed(() => sessionState.value?.active === true);
const desktopVisible = computed(() => status.value?.desktop?.visible === true);
const activePrompt = computed(() => sessionState.value?.prompt ?? null);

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

const sessionDialogTitle = computed(() => {
  if (sessionDialogMode.value === "verify" && sessionDialogTarget.value) {
    return `打开账号会话：${sessionDialogTarget.value.label}`;
  }
  if (sessionDialogMode.value === "relogin" && sessionDialogTarget.value) {
    return `重新登录：${sessionDialogTarget.value.label}`;
  }
  return "通过浏览器登录豆包 / Dola 账号";
});

const sessionBannerClass = computed(() => {
  const s = sessionState.value?.status;
  if (s === "success") return "isSuccess";
  if (s === "error") return "isError";
  return "isActive";
});

const sessionBannerTitle = computed(() => {
  if (!sessionState.value) return "";
  const platformName = sessionState.value.platform === "dola" ? "Dola" : "豆包";
  if (sessionState.value.mode === "verify") {
    return `${platformName} 账号会话${sessionState.value.label ? `：${sessionState.value.label}` : ""}`;
  }
  if (sessionState.value.mode === "relogin") {
    return `${platformName} 重新登录${sessionState.value.label ? `：${sessionState.value.label}` : ""}`;
  }
  return `浏览器登录新 ${platformName} 账号`;
});

const sessionTagType = computed(() => {
  const s = sessionState.value?.status;
  if (s === "success") return "success";
  if (s === "error") return "danger";
  if (s === "capturing") return "warning";
  return "primary";
});

const sessionStatusLabel = computed(() => {
  const map: Record<string, string> = {
    idle: "空闲",
    waiting: "等待操作中",
    capturing: "同步凭证中",
    success: "已完成",
    cancelled: "已取消",
    error: "窗口异常",
  };
  return map[sessionState.value?.status ?? "idle"] ?? "未知";
});

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败";
}

function isAccountBusy(id: string, action?: string) {
  const current = accountBusyMap[id];
  return action ? current === action : Boolean(current);
}

function healthTagType(account: DoubaoPublicAccount) {
  switch (account.health) {
    case "healthy":
      return "success";
    case "cooling":
    case "quota_exhausted":
      return "warning";
    case "captcha":
    case "logged_out":
      return "danger";
    default:
      return "info";
  }
}

function healthTagText(account: DoubaoPublicAccount) {
  switch (account.health) {
    case "healthy":
      return "健康";
    case "cooling": {
      const sec = Math.max(1, Math.ceil(account.cooldownRemainingMs / 1000));
      return `冷却中 (${sec}s)`;
    }
    case "quota_exhausted":
      return "今日额度满";
    case "captcha":
      return "需人机验证";
    case "logged_out":
      return "登录已失效";
    default:
      return "未检测";
  }
}

function subscriptionTierLabel(account: DoubaoPublicAccount) {
  if (account.subscriptionLabel) return account.subscriptionLabel;
  switch (account.subscriptionTier) {
    case "pro":
      return "高级套餐";
    case "plus":
      return "加强套餐";
    case "std":
      return "标准套餐";
    case "exp_work":
      return "工作体验·免费创作";
    case "dola_free":
      return "Dola 免费档";
    default:
      return account.platform === "dola" ? "Dola 免费档" : "免费账号";
  }
}

function subscriptionTierClass(account: DoubaoPublicAccount) {
  switch (account.subscriptionTier) {
    case "pro":
      return "tierPro";
    case "plus":
      return "tierPlus";
    case "std":
      return "tierStd";
    case "exp_work":
      return "tierExpWork";
    case "dola_free":
      return "tierDolaFree";
    default:
      return account.platform === "dola" ? "tierDolaFree" : "tierFree";
  }
}

function poolTierTagType(tier: DoubaoQuotaTier) {
  if (tier === "A") return "success";
  if (tier === "B") return "warning";
  return "danger";
}

function poolTierLabel(tier: DoubaoQuotaTier) {
  if (tier === "A") return "A级";
  if (tier === "B") return "B级";
  return "C级·耗尽";
}

function formatPoints(value: number) {
  if (!Number.isFinite(value)) return "0";
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

function formatNumber(value: number) {
  return Number.isFinite(value) ? value.toLocaleString("zh-CN") : "0";
}

function needsPoolOrHealthReset(account: DoubaoPublicAccount) {
  return (
    account.imagePool.tier !== "A"
    || account.videoPool.tier !== "A"
    || (account.health !== "healthy" && account.health !== "unknown")
  );
}

function formatTime(epochSec: number) {
  if (!epochSec) return "-";
  const date = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function syncConfigDraft(config: DoubaoConfig) {
  configDraft.chromiumPath = config.chromiumPath;
  configDraft.concurrency = config.concurrency;
  configDraft.imageTimeoutSec = config.imageTimeoutSec;
  configDraft.videoTimeoutSec = config.videoTimeoutSec;
  configDraft.preferPlatform = config.preferPlatform;
}

function resetStepDraft() {
  for (const key of Object.keys(stepValues)) delete stepValues[key];
  for (const key of Object.keys(stepChecks)) delete stepChecks[key];
  lastPromptSignature = "";
}

function syncPromptInputs(nextState: DoubaoInteractiveSessionState | null) {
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
  if (stepSubmitting.value || startingSession.value) return true;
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

function stopSessionPolling() {
  if (sessionPollTimer) {
    clearInterval(sessionPollTimer);
    sessionPollTimer = null;
  }
}

function startSessionPolling() {
  stopSessionPolling();
  sessionPollTimer = setInterval(async () => {
    try {
      const next = await getDoubaoSessionStatus();
      const prevStatus = sessionState.value?.status;
      sessionState.value = next;
      syncPromptInputs(next);
      if (!next.active) {
        stopSessionPolling();
        if (next.status === "success" && prevStatus !== "success") {
          directLoginVisible.value = false;
          sessionNoticeVisible.value = true;
          resetStepDraft();
          ElMessage.success(next.message || "账号会话已同步");
          await refreshStatus();
        } else if (next.status === "error" || next.status === "cancelled") {
          directLoginVisible.value = false;
          sessionNoticeVisible.value = true;
          resetStepDraft();
        }
      }
    } catch {
      // 忽略单次轮询网络抖动
    }
  }, 1000);
}

async function refreshStatus() {
  loading.value = true;
  loadError.value = "";
  try {
    const data = await getDoubaoStatus();
    status.value = data;
    sessionState.value = data.login;
    syncPromptInputs(data.login);
    syncConfigDraft(data.config);
    if (data.login.active) {
      sessionNoticeVisible.value = true;
      startSessionPolling();
    } else {
      stopSessionPolling();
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

function openSessionDialog(target?: DoubaoPublicAccount, mode?: "add" | "relogin" | "verify") {
  sessionDialogTarget.value = target ?? null;
  sessionDialogMode.value = mode ?? (target ? "relogin" : "add");
  sessionForm.platform = target?.platform ?? "doubao";
  sessionForm.label = target ? target.label : "";
  sessionForm.proxyServer = target?.proxy?.server ?? "";
  sessionForm.proxyUsername = target?.proxy?.username ?? "";
  sessionForm.proxyPassword = "";
  sessionDialogVisible.value = true;
}

async function handleOpenAccountChrome(account: DoubaoPublicAccount, mode: "relogin" | "verify") {
  accountBusyMap[account.id] = "open";
  resetStepDraft();
  try {
    const state = await startDoubaoSession({
      platform: account.platform,
      mode,
      accountId: account.id,
      label: account.label,
    });
    sessionState.value = state;
    syncPromptInputs(state);
    sessionNoticeVisible.value = true;
    if (mode !== "verify" || !desktopVisible.value) {
      directLoginVisible.value = true;
    }
    startSessionPolling();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleFocusChrome() {
  try {
    await focusDoubaoSession();
  } catch (error) {
    ElMessage.warning(errorMessage(error));
  }
}

async function handleStartSession() {
  startingSession.value = true;
  resetStepDraft();
  try {
    const proxy = sessionForm.proxyServer.trim()
      ? {
          server: sessionForm.proxyServer.trim(),
          username: sessionForm.proxyUsername.trim() || undefined,
          password: sessionForm.proxyPassword.trim() || undefined,
        }
      : undefined;
    const state = await startDoubaoSession({
      platform: sessionForm.platform,
      mode: sessionDialogMode.value,
      accountId: sessionDialogTarget.value?.id,
      label: sessionForm.label.trim() || undefined,
      proxy,
    });
    sessionState.value = state;
    syncPromptInputs(state);
    sessionNoticeVisible.value = true;
    sessionDialogVisible.value = false;
    directLoginVisible.value = true;
    startSessionPolling();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    startingSession.value = false;
  }
}

async function handleSubmitStep(action?: LoginPromptAction) {
  if (stepSubmitting.value || !sessionActive.value) return;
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
    const next = await submitDoubaoLoginStep({
      values,
      checks,
      clickActionId: action?.id,
      clickLabel: action?.label,
      pressEnter: !action,
    });
    sessionState.value = next;
    syncPromptInputs(next);
    if (!next.active) {
      stopSessionPolling();
      directLoginVisible.value = false;
      resetStepDraft();
      if (next.status === "success") {
        sessionNoticeVisible.value = true;
        ElMessage.success(next.message || "账号登录成功");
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
    const state = await captureDoubaoSessionNow();
    sessionState.value = state;
    if (state.status === "success") {
      stopSessionPolling();
      directLoginVisible.value = false;
      resetStepDraft();
      ElMessage.success(state.message || "账号登录态已同步");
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

async function handleCancelSession() {
  try {
    const state = await cancelDoubaoSession();
    sessionState.value = state;
    stopSessionPolling();
    directLoginVisible.value = false;
    resetStepDraft();
    ElMessage.info("已取消登录会话");
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

function openImportDialog() {
  importForm.platform = "doubao";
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
    const result = await addDoubaoAccounts({
      platform: importForm.platform,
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
      ElMessage.success(result.added.length > 1 ? `成功导入 ${result.added.length} 个账号` : "账号已导入");
    }
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    importing.value = false;
  }
}

function openEditDialog(account: DoubaoPublicAccount, cookieMode: boolean) {
  editCookieMode.value = cookieMode;
  editForm.id = account.id;
  editForm.label = account.label;
  editForm.weight = account.weight;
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
    await updateDoubaoAccount({
      id: editForm.id,
      label: editForm.label.trim(),
      weight: editForm.weight,
      notes: editForm.notes.trim(),
      rawCookies: editForm.rawCookies.trim() || undefined,
    });
    editDialogVisible.value = false;
    ElMessage.success(editCookieMode.value ? "Cookie 已更新" : "账号信息已保存");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingEdit.value = false;
  }
}

function openProxyDialog(account: DoubaoPublicAccount) {
  proxyTarget.value = account;
  proxyForm.server = account.proxy?.server ?? "";
  proxyForm.username = account.proxy?.username ?? "";
  proxyForm.password = "";
  proxyForm.hasSavedPassword = account.proxy?.hasPassword ?? false;
  proxyTestResult.value = null;
  proxyDialogVisible.value = true;
}

async function handleTestProxy() {
  const target = proxyTarget.value;
  if (!target) return;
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
    const res = await testDoubaoProxy({
      platform: target.platform,
      proxy,
      accountId: target.id,
      keepProxyPassword: proxyForm.hasSavedPassword && !proxyForm.password.trim(),
    });
    const ipPart = res.egressIp ? `出口 IP：${res.egressIp} · ` : "";
    proxyTestResult.value = {
      ok: res.ok,
      summary: `${ipPart}${res.latencyMs}ms · ${res.message}`,
    };
  } catch (error) {
    proxyTestResult.value = { ok: false, summary: errorMessage(error) };
  } finally {
    testingProxy.value = false;
  }
}

async function handleSaveProxy() {
  const target = proxyTarget.value;
  if (!target) return;
  savingProxy.value = true;
  try {
    const server = proxyForm.server.trim();
    if (!server) {
      await updateDoubaoAccount({ id: target.id, clearProxy: true });
    } else {
      await updateDoubaoAccount({
        id: target.id,
        proxy: {
          server,
          username: proxyForm.username.trim() || undefined,
          password: proxyForm.password.trim() || undefined,
        },
        keepProxyPassword: proxyForm.hasSavedPassword && !proxyForm.password.trim(),
      });
    }
    proxyDialogVisible.value = false;
    ElMessage.success(server ? "代理配置已保存" : "已切换为直连");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingProxy.value = false;
  }
}

async function handleClearProxy() {
  const target = proxyTarget.value;
  if (!target) return;
  savingProxy.value = true;
  try {
    await updateDoubaoAccount({ id: target.id, clearProxy: true });
    proxyDialogVisible.value = false;
    ElMessage.success("已清除该账号代理配置");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingProxy.value = false;
  }
}

async function handleToggleEnabled(account: DoubaoPublicAccount, enabled: boolean) {
  accountBusyMap[account.id] = "toggle";
  try {
    await updateDoubaoAccount({ id: account.id, enabled });
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleTestAccount(account: DoubaoPublicAccount) {
  accountBusyMap[account.id] = "test";
  try {
    const result = await testDoubaoAccount(account.id);
    if (result.ok) ElMessage.success(`${account.label}：${result.message}`);
    else ElMessage.error(`${account.label}：${result.message}`);
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleClearCooldown(account: DoubaoPublicAccount) {
  accountBusyMap[account.id] = "reset";
  try {
    await clearDoubaoAccountCooldown(account.id, "all");
    ElMessage.success(`${account.label} 已恢复 A 级与可用状态`);
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleDeleteAccount(account: DoubaoPublicAccount) {
  try {
    await ElMessageBox.confirm(`确认删除账号「${account.label}」？将同时移除该账号保存的 Cookie 与本地会话配置。`, "删除确认", {
      type: "warning",
      confirmButtonText: "删除",
      cancelButtonText: "取消",
    });
  } catch {
    return;
  }
  accountBusyMap[account.id] = "delete";
  try {
    await deleteDoubaoAccount(account.id);
    ElMessage.success("账号已删除");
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
    await saveDoubaoConfig({
      chromiumPath: configDraft.chromiumPath.trim(),
      concurrency: configDraft.concurrency,
      imageTimeoutSec: configDraft.imageTimeoutSec,
      videoTimeoutSec: configDraft.videoTimeoutSec,
      preferPlatform: configDraft.preferPlatform,
    });
    ElMessage.success("豆包 / Dola 运行配置已保存");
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
    if (visible) {
      void refreshStatus();
    } else {
      stopSessionPolling();
    }
  },
);

onMounted(() => {
  if (props.visible) {
    void refreshStatus();
  }
});

onBeforeUnmount(() => {
  stopSessionPolling();
});
</script>

<style lang="scss" scoped>
.doubaoPanel {
  display: flex;
  flex-direction: column;
  gap: 20px;

  .settingSection {
    &:not(:first-child) {
      padding-top: 16px;
      border-top: 1px solid var(--el-border-color-lighter);
    }

    h3 {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      color: var(--el-text-color-primary);
    }

    .description {
      margin: 8px 0 0;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      line-height: 1.65;

      code {
        padding: 1px 4px;
        border-radius: 4px;
        background: var(--el-fill-color-light);
        font-size: 11px;
      }
    }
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

  .statsBar {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(112px, 1fr));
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

    .statSub {
      font-size: 11px;
      font-weight: 400;
      color: var(--el-text-color-secondary);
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

    .tierStats {
      display: inline-flex;
      align-items: baseline;
      gap: 3px;
      font-variant-numeric: tabular-nums;

      .tierA {
        color: var(--el-color-success);
      }

      .tierB {
        color: var(--el-color-warning);
      }

      .tierC {
        color: var(--el-color-danger);
      }

      .tierSep {
        font-size: 13px;
        font-weight: 400;
        color: var(--el-text-color-placeholder);
      }
    }
  }

  .sessionBanner {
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

    .sessionBannerBody {
      min-width: 0;
      flex: 1;
    }

    .sessionBannerTitle {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      color: var(--el-text-color-primary);
    }

    .sessionBannerMessage {
      margin: 4px 0 0;
      font-size: 12px;
      color: var(--el-text-color-regular);
      line-height: 1.5;
    }

    .sessionBannerUrl {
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

    .sessionBannerActions {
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
      max-width: 480px;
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

    .subscriptionBadge {
      display: inline-flex;
      align-items: center;
      height: 22px;
      padding: 0 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 600;
      line-height: 1;
      flex-shrink: 0;
      border: 1px solid transparent;

      &.tierPro {
        color: #9a6700;
        background: #fff8db;
        border-color: #f3d27a;
      }

      &.tierPlus {
        color: #6b21a8;
        background: #f3e8ff;
        border-color: #d8b4fe;
      }

      &.tierStd {
        color: #1d4ed8;
        background: #dbeafe;
        border-color: #93c5fd;
      }

      &.tierExpWork {
        color: #9a3412;
        background: #f5f0eb;
        border-color: #e7c9b0;
      }

      &.tierFree,
      &.tierDolaFree {
        color: var(--el-text-color-secondary);
        background: var(--el-fill-color-light);
        border-color: var(--el-border-color);
      }
    }

    .quotaBalanceTag {
      display: inline-flex;
      align-items: center;
      height: 22px;
      padding: 0 7px;
      border-radius: 4px;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: var(--el-color-primary);
      background: var(--el-color-primary-light-9);
      border: 1px solid var(--el-color-primary-light-7);
    }

    .poolStatusBar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 16px;
      padding: 7px 10px;
      border-radius: var(--el-border-radius-small);
      border: 1px solid var(--el-border-color-extra-light);
      background: var(--el-fill-color-blank);
    }

    .poolChip {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 12px;

      .poolName {
        font-weight: 600;
        color: var(--el-text-color-regular);
      }

      .poolDetail {
        color: var(--el-text-color-secondary);
        font-size: 11px;
        font-variant-numeric: tabular-nums;
      }
    }

    .accountMetaGrid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 8px 14px;
      padding: 8px 10px;
      border-radius: var(--el-border-radius-small);
      background: var(--el-fill-color-lighter);
    }

    .subscriptionItem .metaValue {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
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
    grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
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
    animation: doubaoSpin 0.85s linear infinite;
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

@keyframes doubaoSpin {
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

.modeRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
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
