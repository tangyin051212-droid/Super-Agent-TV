<template>
  <div class="chatgptPanel">
    <section class="introCard">
      <loginAccountHeader
        :count="accounts.length"
        :active="Boolean(activeLoginId)"
        :starting="openingWindow"
        :loading="loading"
        :loadError="loadError"
        @login="handleLoginButton"
        @importAccounts="openImportPanel"
        @refresh="handleRefresh"
      />
      <p class="compactHint">登录后自动识别头像、名称、邮箱或手机号、订阅和额度。</p>
    </section>

    <p v-if="activeLoginId" class="loginHint">登录窗口已打开，正在等待登录结果；登录成功后将自动识别并同步账号信息。</p>

    <div v-if="accounts.length" class="accountList">
      <accountCard
        v-for="account in accounts"
        :key="account.id"
        :account="account"
        :busyAction="accountBusyMap[account.id]"
        @toggle="handleToggleEnabled"
        @refreshAccount="handleRefreshAccount"
        @relogin="handleWindowRelogin"
        @openAccount="handleOpenAccount"
        @updateCredential="openCredentialDialog"
        @edit="openEditDialog"
        @remove="handleRemove"
      />
    </div>
    <el-empty v-else-if="!loading" description="尚未添加 ChatGPT 账号" :image-size="60" />

    <el-dialog
      v-model="importDialogVisible"
      title="导入 ChatGPT Cookie / 会话"
      width="min(620px, calc(100vw - 32px))"
      appendToBody
    >
      <div class="dialogForm">
        <el-input v-model="labelDraft" placeholder="账号备注（可选）" maxlength="80" clearable />
        <p class="importTip">粘贴已登录账号的会话 JSON（含 accessToken）、完整 Cookie 或 __Secure-next-auth.session-token，导入后自动识别资料与额度。</p>
        <el-input
          v-model="credentialInput"
          type="textarea"
          dir="ltr"
          :rows="8"
          placeholder='粘贴会话 JSON（含 "accessToken"），或粘贴 Cookie（含 __Secure-next-auth.session-token）'
        />
      </div>
      <template #footer>
        <el-button @click="importDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="importing" @click="handleImportMain">导入并识别</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="editDialogVisible"
      title="编辑账号备注"
      width="min(480px, calc(100vw - 32px))"
      alignCenter
      appendToBody
    >
      <div class="dialogForm">
        <div class="fieldGroup">
          <label>账号备注</label>
          <el-input v-model="editForm.label" placeholder="账号备注（可选）" maxlength="80" clearable />
        </div>
      </div>
      <template #footer>
        <el-button @click="editDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="savingEdit" @click="handleSaveEdit">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="credentialDialogVisible"
      title="更新 Cookie / 会话"
      width="min(620px, calc(100vw - 32px))"
      alignCenter
      appendToBody
    >
      <div class="dialogForm">
        <p class="importTip">粘贴已登录的会话 JSON 或完整 Cookie 进行更新。</p>
        <div class="fieldGroup">
          <label>会话 JSON 或 Cookie</label>
          <el-input
            v-model="credentialForm.credential"
            type="textarea"
            dir="ltr"
            :rows="6"
            placeholder='粘贴含 "accessToken" 的 JSON 或完整 Cookie'
          />
        </div>
      </div>
      <template #footer>
        <el-button @click="credentialDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="importing" @click="handleImportDialog">确认更新</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import accountCard from "./accountCard.vue";
import loginAccountHeader from "../loginAccountHeader.vue";
import {
  addChatGptByCookie,
  deleteChatGptAccount,
  focusChatGptLogin,
  getChatGptStatus,
  refreshChatGptAccount,
  startChatGptLogin,
  updateChatGptAccount,
  type ChatGptAccount,
} from "@/api/chatgpt";
import { accountFailureNotice } from "@/lib/accountState";

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });

const accounts = ref<ChatGptAccount[]>([]);
const activeLoginIds = ref<string[]>([]);
const loading = ref(false);
const loadError = ref("");
const openingWindow = ref(false);
const importing = ref(false);
const savingEdit = ref(false);
const credentialInput = ref("");
const labelDraft = ref("");
const importDialogVisible = ref(false);
const accountBusyMap = reactive<Record<string, string>>({});
let pollTimer: ReturnType<typeof setInterval> | undefined;

const editDialogVisible = ref(false);
const editForm = reactive({ accountId: "", label: "" });
const credentialDialogVisible = ref(false);
const credentialForm = reactive({ accountId: "", credential: "" });

const activeLoginId = computed(() => activeLoginIds.value[0] || "");

function openImportPanel() {
  labelDraft.value = "";
  credentialInput.value = "";
  importDialogVisible.value = true;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function hasBusyOperation() {
  return openingWindow.value || importing.value || savingEdit.value || Object.keys(accountBusyMap).length > 0;
}

async function refresh(silent = false) {
  if (!silent) loading.value = true;
  try {
    const data = await getChatGptStatus();
    accounts.value = data.accounts;
    activeLoginIds.value = (data.login || []).filter(item => item.active).map(item => item.accountId);
    loadError.value = "";
  } catch (error) {
    if (!silent) loadError.value = errorText(error);
  } finally {
    if (!silent) loading.value = false;
  }
}

async function handleRefresh() {
  await refresh();
  if (!loadError.value) ElMessage.success("账号列表已刷新");
}

async function handleLoginButton() {
  if (activeLoginId.value) {
    await focusChatGptLogin(activeLoginId.value).catch(() => undefined);
    return;
  }
  await handleOpenWindowLogin();
}

async function handleOpenWindowLogin() {
  openingWindow.value = true;
  try {
    const result = await startChatGptLogin({ mode: "window" });
    await refresh(true);
    ElMessage.success(result.message || "已打开 ChatGPT 登录窗口");
  } catch (error) {
    ElMessage.error(errorText(error));
  } finally {
    openingWindow.value = false;
  }
}

async function handleWindowReloginById(accountId: string) {
  accountBusyMap[accountId] = "relogin";
  try {
    const result = await startChatGptLogin({ mode: "window", accountId });
    credentialDialogVisible.value = false;
    await refresh(true);
    ElMessage.success(result.message || "已打开 ChatGPT 登录窗口，请在窗口内完成重新登录");
  } catch (error) {
    ElMessage.error(errorText(error));
  } finally {
    delete accountBusyMap[accountId];
  }
}

function handleWindowRelogin(account: ChatGptAccount) {
  void handleWindowReloginById(account.id);
}

async function handleOpenAccount(account: ChatGptAccount) {
  if (accountBusyMap[account.id]) return;
  accountBusyMap[account.id] = "open";
  try {
    const result = await startChatGptLogin({ mode: "account", accountId: account.id });
    ElMessage.success(result.message || "已打开当前 ChatGPT 账号窗口");
  } catch (error) {
    ElMessage.error(errorText(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleImportMain() {
  const value = credentialInput.value.trim();
  if (!value) {
    ElMessage.warning("请先粘贴会话 JSON 或 Cookie");
    return;
  }
  importing.value = true;
  try {
    const account = await addChatGptByCookie({
      cookie: value,
      label: labelDraft.value.trim() || undefined,
    });
    credentialInput.value = "";
    labelDraft.value = "";
    importDialogVisible.value = false;
    await refresh(true);
    ElMessage.success(`已识别账号：${account.identity?.name || ""}（${account.identity?.email || account.label}）`);
  } catch (error) {
    ElMessage.error(errorText(error));
  } finally {
    importing.value = false;
  }
}

function openCredentialDialog(account: ChatGptAccount) {
  credentialForm.accountId = account.id;
  credentialForm.credential = "";
  credentialDialogVisible.value = true;
}

async function handleImportDialog() {
  if (!credentialForm.credential.trim()) {
    ElMessage.warning("请粘贴会话 JSON 或 Cookie");
    return;
  }
  importing.value = true;
  try {
    const account = await addChatGptByCookie({
      cookie: credentialForm.credential.trim(),
      accountId: credentialForm.accountId || undefined,
    });
    credentialDialogVisible.value = false;
    await refresh(true);
    ElMessage.success(`凭据已更新：${account.identity?.email || account.label}`);
  } catch (error) {
    ElMessage.error(errorText(error));
  } finally {
    importing.value = false;
  }
}

async function handleRefreshAccount(account: ChatGptAccount) {
  if (accountBusyMap[account.id]) return;
  accountBusyMap[account.id] = "refresh";
  try {
    const result = await refreshChatGptAccount(account.id);
    const item = result.account || account;
    const status = item.identity?.profileStatus;
    if (item.health === "expired" || status === "reauth") ElMessage.error("登录已过期，请重新登录");
    else if (status === "unavailable") ElMessage.warning("网络连接异常：页面暂时读不到，已保留上次识别结果");
    else if (result.ready) ElMessage.success("已重新识别账号资料、订阅和额度");
    else ElMessage.info(item.identity?.profileNotice || "暂未读取到账号资料，请稍后重试");
  } catch (error) {
    const failure = accountFailureNotice(error);
    if (failure.key === "reauth") ElMessage.error(`${failure.title}，请重新登录`);
    else ElMessage.warning(`${failure.title}：${failure.detail}`);
  } finally {
    await refresh(true);
    delete accountBusyMap[account.id];
  }
}

async function handleToggleEnabled(account: ChatGptAccount, enabled: boolean) {
  if (accountBusyMap[account.id]) return;
  accountBusyMap[account.id] = "toggle";
  try {
    await updateChatGptAccount({ accountId: account.id, enabled });
    account.enabled = enabled;
    await refresh(true);
  } catch {
    ElMessage.error("账号状态更新失败，请重试");
  } finally {
    delete accountBusyMap[account.id];
  }
}

function openEditDialog(account: ChatGptAccount) {
  editForm.accountId = account.id;
  editForm.label = account.label;
  editDialogVisible.value = true;
}

async function handleSaveEdit() {
  if (!editForm.accountId) return;
  savingEdit.value = true;
  try {
    await updateChatGptAccount({
      accountId: editForm.accountId,
      label: editForm.label.trim() || undefined,
    });
    editDialogVisible.value = false;
    await refresh(true);
    ElMessage.success("账号备注已保存");
  } catch (error) {
    ElMessage.error(errorText(error));
  } finally {
    savingEdit.value = false;
  }
}

async function handleRemove(account: ChatGptAccount) {
  if (accountBusyMap[account.id]) return;
  try {
    await ElMessageBox.confirm(
      `确定删除 ChatGPT 账号「${account.identity?.email || account.identity?.name || account.label}」吗？删除后需要重新登录或导入。`,
      "删除账号",
      { type: "warning", confirmButtonText: "删除", cancelButtonText: "取消" },
    );
  } catch {
    return;
  }
  accountBusyMap[account.id] = "delete";
  try {
    await deleteChatGptAccount(account.id);
    await refresh(true);
    ElMessage.success("账号已删除");
  } catch (error) {
    ElMessage.error(errorText(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function poll() {
  if (!props.visible || hasBusyOperation()) return;
  await refresh(true);
}

watch(() => props.visible, visible => {
  if (visible) void refresh(true);
});

onMounted(() => {
  void refresh();
  pollTimer = setInterval(() => { void poll(); }, 5000);
});

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer);
});
</script>

<style lang="scss" scoped>
.chatgptPanel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  overflow: auto;
  padding-bottom: 16px;
}

.introCard {
  padding: 16px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 12px;
  background: var(--el-bg-color-overlay);
}

.compactHint {
  margin: 6px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.loginHint {
  margin: 0;
  color: var(--el-color-primary);
  font-size: 12px;
}

.accountList {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dialogForm {
  display: flex;
  flex-direction: column;
  gap: 12px;

  .importTip {
    margin: 0;
    color: var(--el-text-color-regular);
    font-size: 12px;
    line-height: 1.6;
  }

  .fieldGroup {
    display: flex;
    flex-direction: column;
    gap: 6px;

    label {
      color: var(--el-text-color-regular);
      font-size: 12px;
    }
  }
}
</style>
