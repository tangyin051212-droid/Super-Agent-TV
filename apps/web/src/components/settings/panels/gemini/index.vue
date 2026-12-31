<template>
  <div class="geminiPanel">
    <section class="introCard">
      <loginAccountHeader
        :count="accounts.length"
        :active="Boolean(loginAccount)"
        :starting="starting"
        :loading="loading"
        :loadError="loadError"
        @login="startLogin"
        @importAccounts="openImportDialog"
        @refresh="refresh"
      />
      <p class="compactHint">登录后自动识别头像、名称、邮箱或手机号、订阅和五小时 / 每周额度。</p>
    </section>

    <div v-if="loginAccount" class="loginCard" role="status">
      <strong>{{ loginAccount.ready ? "登录成功" : "等待登录" }}</strong>
      <span>{{ loginAccount.ready ? "正在读取账号信息和额度。" : "请在刚打开的独立浏览器窗口中完成 Google / Gemini 登录。" }}</span>
    </div>

    <div class="accountList">
      <loginAccountCard
        v-for="account in accounts"
        :key="account.id"
        :avatar="account.identity?.avatar || ''"
        :name="account.identity?.name || account.label || 'Gemini 账号'"
        :login="loginLabel(account)"
        :plan="account.identity?.plan || ''"
        :state="accountState(account)"
        :notice="stateNotice(account)"
        :enabled="account.enabled"
        :busy="isAccountBusy(account.id)"
        :busyAction="accountBusyMap[account.id]"
        :switchBusy="isAccountBusy(account.id, 'toggle')"
        :recheckBusy="isAccountBusy(account.id, 'refresh')"
        @toggle="value => handleToggleEnabled(account, value)"
        @recheck="refreshAccount(account)"
        @open="openAccount(account)"
        @relogin="relogin(account)"
        @remove="remove(account)"
      >
        <template #quota>
          <div class="quotaGrid">
            <div class="quotaItem">
              <div class="quotaHead"><span>五小时周期</span><strong>{{ quotaText(account.quota?.fiveHours) }}</strong></div>
              <div class="progressTrack"><div class="progressFill" :class="quotaClass(account.quota?.fiveHours)" :style="{ width: `${quotaWidth(account.quota?.fiveHours)}%` }" /></div>
              <small>{{ account.quota?.fiveHours?.resetsIn || "未读取重置时间" }}</small>
            </div>
            <div class="quotaItem">
              <div class="quotaHead"><span>每周限额</span><strong>{{ quotaText(account.quota?.week) }}</strong></div>
              <div class="progressTrack"><div class="progressFill" :class="quotaClass(account.quota?.week)" :style="{ width: `${quotaWidth(account.quota?.week)}%` }" /></div>
              <small>{{ account.quota?.week?.resetsIn || "未读取重置时间" }}</small>
            </div>
          </div>
        </template>
      </loginAccountCard>
    </div>
    <el-empty v-if="!accounts.length && !loading" description="尚未添加 Gemini 账号" :image-size="60" />

    <el-dialog v-model="importDialogVisible" title="导入 Gemini Cookie" width="min(620px, calc(100vw - 32px))" appendToBody>
      <div class="dialogForm">
        <el-input v-model="importLabel" placeholder="账号名称（可选）" maxlength="80" clearable />
        <el-input v-model="importCookie" type="textarea" :rows="8" dir="ltr" placeholder="粘贴 Gemini / Google Cookie 字符串，或 Cookie JSON 数组" />
      </div>
      <template #footer>
        <el-button @click="importDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="importing" @click="importCookies">导入并识别</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { captureGeminiLogin, closeGeminiLogin, deleteGeminiAccount, getGeminiStatus, refreshGeminiAccount, startGeminiLogin, updateGeminiAccount, type GeminiAccount } from "@/api/gemini";
import loginAccountHeader from "../loginAccountHeader.vue";
import loginAccountCard from "../loginAccountCard.vue";
import { maskedLogin } from "@/lib/loginAccount";
import { accountFailureNotice, accountStateOf, hasAccountProfile, type AccountSessionState } from "@/lib/accountState";

const accounts = ref<GeminiAccount[]>([]);
const loading = ref(false);
const starting = ref(false);
const accountBusyMap = reactive<Record<string, string>>({});
const loginAccount = ref<{ accountId: string; ready: boolean }>();
const importDialogVisible = ref(false);
const importing = ref(false);
const importCookie = ref("");
const importLabel = ref("");
const loadError = ref("");
let timer: ReturnType<typeof setInterval> | undefined;
let lastStatusPollAt = 0;
let loginStartedAt = 0;

const loginId = computed(() => loginAccount.value?.accountId);
function openImportDialog() {
  importLabel.value = "";
  importCookie.value = "";
  importDialogVisible.value = true;
}
async function refresh() {
  loading.value = true;
  loadError.value = "";
  try {
    accounts.value = (await getGeminiStatus()).accounts;
    lastStatusPollAt = Date.now();
  } catch (error) { loadError.value = error instanceof Error ? error.message : "账号加载失败，请刷新重试"; }
  finally { loading.value = false; }
}

// 服务端后台定时复查已写入缓存，前端只低频拉取状态，不重复触发页面读取。
async function refreshStatusSilently() {
  try {
    const data = await getGeminiStatus();
    accounts.value = data.accounts;
    lastStatusPollAt = Date.now();
  } catch {
    // 单次轮询失败不打断登录流程，用户仍可手动点击刷新。
  }
}
async function startLogin() {
  starting.value = true;
  try {
    const result = await startGeminiLogin({ openOnly: false });
    if (result.ready) {
      loginAccount.value = undefined;
      await refreshStatusSilently();
      ElMessage.success("Gemini 账号已自动识别资料、订阅和额度");
    } else {
      loginStartedAt = Date.now();
      loginAccount.value = { accountId: result.account.id, ready: false };
      await refreshStatusSilently();
      ElMessage.success("已打开独立 Gemini 登录窗口，完成登录后将自动识别账号资料与额度");
    }
  } catch (error) { ElMessage.error(error instanceof Error ? error.message : String(error)); } finally { starting.value = false; }
}
async function importCookies() {
  if (!importCookie.value.trim()) { ElMessage.warning("请先粘贴 Cookie"); return; }
  importing.value = true;
  try {
    const result = await startGeminiLogin({ label: importLabel.value.trim() || undefined, cookie: importCookie.value.trim() });
    importDialogVisible.value = false;
    importCookie.value = "";
    importLabel.value = "";
    await refresh();
    if (result.ready) ElMessage.success("Gemini 账号已导入并识别");
    else ElMessage.info("Cookie 已导入，请在独立窗口完成登录验证");
  } catch (error) { ElMessage.error(error instanceof Error ? error.message : String(error)); }
  finally { importing.value = false; }
}
async function capture() {
  if (!loginId.value) return;
  try { const result = await captureGeminiLogin(loginId.value); await refresh(); if (result.ready) { await closeGeminiLogin(result.account.id).catch(() => {}); loginAccount.value = undefined; ElMessage.success("Gemini 账号已识别"); } else loginAccount.value = { accountId: result.account.id, ready: false }; } catch (error) { ElMessage.error(error instanceof Error ? error.message : String(error)); }
}
function isAccountBusy(id: string, action?: string) {
  return action ? accountBusyMap[id] === action : Boolean(accountBusyMap[id]);
}

// 重新识别 = 头像、名称、邮箱、订阅、额度整套重读。服务端读失败时保留上一次
// 已识别的资料，这里只播报本次结论，不清空卡片上已显示的内容。
async function refreshAccount(account: GeminiAccount) {
  if (isAccountBusy(account.id)) return;
  accountBusyMap[account.id] = "refresh";
  try {
    const result = await refreshGeminiAccount(account.id);
    const index = accounts.value.findIndex((item) => item.id === result.id);
    if (index >= 0) accounts.value[index] = result;
    const identified = hasAccountProfile(result.identity ?? {}, result.quota);
    const pStatus = result.identity?.profileStatus;
    if (result.health === "expired" || pStatus === "reauth") ElMessage.error("登录已过期，请重新登录");
    else if (pStatus === "unavailable") ElMessage.warning("网络连接异常：页面暂时读不到，已保留上次识别结果");
    else if (pStatus && pStatus !== "ok") ElMessage.warning(result.identity?.profileNotice || "账号资料读取失败，已保留上次识别结果");
    else if (identified && result.quota) ElMessage.success("已重新识别账号资料、订阅和额度");
    else if (identified) ElMessage.info("账号资料已识别，平台暂未提供额度数值");
    else ElMessage.info("暂未读取到账号资料，请在窗口中完成登录后重试");
  } catch (error) {
    const failure = accountFailureNotice(error);
    if (failure.key === "reauth") ElMessage.error(`${failure.title}，请重新登录`);
    else ElMessage.warning(`${failure.title}：${failure.detail}`);
  } finally {
    await refreshStatusSilently();
    delete accountBusyMap[account.id];
  }
}
async function handleToggleEnabled(account: GeminiAccount, enabled: boolean) {
  accountBusyMap[account.id] = "toggle";
  try {
    await updateGeminiAccount({ accountId: account.id, enabled });
    account.enabled = enabled;
    await refreshStatusSilently();
  } catch { ElMessage.error("账号状态更新失败，请重试"); }
  finally { delete accountBusyMap[account.id]; }
}
async function openAccount(account: GeminiAccount) {
  if (isAccountBusy(account.id)) return;
  accountBusyMap[account.id] = "open";
  try {
    const result = await startGeminiLogin({ accountId: account.id, openOnly: true });
    if (result?.ready) { loginAccount.value = undefined; await refreshStatusSilently(); ElMessage.success("已打开当前 Gemini 账号窗口"); }
    else if (result) loginAccount.value = { accountId: account.id, ready: false };
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : String(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}
async function relogin(account: GeminiAccount) {
  if (isAccountBusy(account.id)) return;
  accountBusyMap[account.id] = "relogin";
  try {
    const result = await startGeminiLogin({ accountId: account.id, forceNew: true });
    if (result?.ready) { loginAccount.value = undefined; await refreshStatusSilently(); ElMessage.success("已重新登录并识别账号"); }
    else if (result) { loginStartedAt = Date.now(); loginAccount.value = { accountId: account.id, ready: false }; await refreshStatusSilently(); }
  } catch (error) { ElMessage.error(error instanceof Error ? error.message : String(error)); }
  finally { delete accountBusyMap[account.id]; }
}
async function remove(account: GeminiAccount) {
  if (isAccountBusy(account.id)) return;
  try {
    await ElMessageBox.confirm("确定删除该 Gemini 账号卡及本地会话吗？", "删除账号", { type: "warning", confirmButtonText: "删除", cancelButtonText: "取消" });
  } catch {
    return;
  }
  accountBusyMap[account.id] = "delete";
  try {
    await deleteGeminiAccount(account.id); await refreshStatusSilently(); ElMessage.success("账号已删除");
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : String(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}
function quotaText(value?: { usedPercent?: number }) { return value?.usedPercent === undefined ? "未知" : `剩余 ${Math.max(0, 100 - value.usedPercent)}%`; }
function quotaWidth(value?: { usedPercent?: number }) { return value?.usedPercent === undefined ? 0 : Math.max(0, Math.min(100, 100 - value.usedPercent)); }
function quotaClass(value?: { usedPercent?: number }) { const remaining = quotaWidth(value); return value?.usedPercent === undefined ? "empty" : remaining <= 0 ? "danger" : remaining <= 20 ? "warning" : "normal"; }
/** 后端会话健康度 → 统一账号状态口径的会话档位。 */
const GEMINI_SESSION_BY_HEALTH: Record<GeminiAccount["health"], AccountSessionState> = {
  ready: "ready",
  waiting: "waiting",
  challenge: "failed",
  expired: "expired",
  unknown: "unknown",
  unlinked: "unknown",
};

/** 五平台统一的账号状态判定：最近一次整套识别结果优先于会话健康度。 */
function accountState(account: GeminiAccount) {
  const identity = account.identity;
  return accountStateOf({
    enabled: account.enabled,
    session: GEMINI_SESSION_BY_HEALTH[account.health] ?? "unknown",
    hasProfile: hasAccountProfile(identity ?? {}, account.quota),
    profileStatus: identity?.profileStatus,
    profileNotice: identity?.profileNotice,
    lastError: account.message,
  });
}

function stateNotice(account: GeminiAccount) {
  const state = accountState(account);
  if (state.key === "ok" || state.key === "disabled") return "";
  return state.detail || state.text;
}

function loginLabel(account: GeminiAccount) {
  const masked = maskedLogin(account.identity?.email || "");
  if (masked) return masked;
  const key = accountState(account).key;
  if (key === "reauth") return "登录已过期，请重新登录";
  if (key === "network") return "暂时读不到账号页面";
  return "暂未识别邮箱或手机号";
}
async function pollLoginCompletion() {
  const current = loginAccount.value;
  if (!current) return;
  try {
    const data = await getGeminiStatus();
    accounts.value = data.accounts;
    lastStatusPollAt = Date.now();
    const stillActive = (data.login || []).some(item => item.active && item.accountId === current.accountId);
    if (!stillActive && Date.now() - loginStartedAt > 3000) {
      loginAccount.value = undefined;
      const row = data.accounts.find(item => item.id === current.accountId)
        ?? (loginStartedAt ? data.accounts.find(item => (item.identity?.checkedAt ?? 0) >= loginStartedAt - 10_000 && item.health === "ready") : undefined);
      if (row?.health === "ready" && (row.identity?.email || row.identity?.name)) {
        ElMessage.success("Gemini 登录成功，已自动识别账号资料、订阅和额度");
      } else if (row) {
        ElMessage.info("登录窗口已关闭，账号当前资料已更新");
      }
    }
  } catch { /* 单次轮询失败忽略 */ }
}
onMounted(() => {
  void refresh();
  timer = setInterval(() => {
    if (loginAccount.value) void pollLoginCompletion();
    else if (Date.now() - lastStatusPollAt >= 30_000) void refreshStatusSilently();
  }, 2000);
});
onUnmounted(() => { if (timer) clearInterval(timer); });
</script>

<style lang="scss" scoped>
.geminiPanel { display: flex; flex-direction: column; gap: 14px; overflow: auto; padding-bottom: 16px; }
.introCard, .loginCard { padding: 16px; border: 1px solid var(--el-border-color-light); border-radius: 12px; background: var(--el-bg-color-overlay); }
.compactHint { margin: 6px 0 0; color: var(--el-text-color-secondary); font-size: 12px; line-height: 1.6; }
.loginCard { display: flex; flex-wrap: wrap; gap: 8px; font-size: 13px; }
.accountList { display: flex; flex-direction: column; gap: 12px; }
.quotaGrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.quotaItem { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 8px; background: var(--el-fill-color-light); }
.quotaHead { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
.quotaItem strong { font-size: 15px; }
.quotaItem small { color: var(--el-text-color-secondary); font-size: 12px; }
.progressTrack { height: 8px; overflow: hidden; border-radius: 999px; background: var(--el-fill-color-dark); }
.progressFill { height: 100%; border-radius: inherit; transition: width .25s ease; background: var(--el-color-success); }
.progressFill.warning { background: var(--el-color-warning); }
.progressFill.danger { background: var(--el-color-danger); }
.progressFill.empty { background: var(--el-fill-color); }
.dialogForm { display: flex; flex-direction: column; gap: 12px; }
@media (max-width: 680px) { .quotaGrid { grid-template-columns: 1fr; } }
</style>
