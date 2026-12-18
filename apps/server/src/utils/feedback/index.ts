import { isAbsolute } from "node:path";

const repository = "repos/tangyin051212-droid/Super-Agent-TV";
const branch = "heads/bug-reports";

// 只有维护者显式配置绝对路径时才使用本机 CLI。授权始终由 gh 管理，不读取、缓存或回传凭据。
export function reportTransport() {
  const token = process.env.SUPER_AGENT_REPORT_TOKEN?.trim();
  const executable = process.env.SUPER_AGENT_REPORT_GH?.trim();
  if (token) return "service";
  if (executable && isAbsolute(executable) && /[\\/]gh(?:\.exe)?$/i.test(executable)) return "cli";
  return null;
}

async function github(path: string, signal: AbortSignal, body?: object, method = body ? "POST" : "GET") {
  const endpoint = `${repository}${path}`;
  const mode = reportTransport();
  if (mode === "service") {
    return fetch(`https://api.github.com/${endpoint}`, {
      method, signal, redirect: "error",
      headers: { Authorization: `Bearer ${process.env.SUPER_AGENT_REPORT_TOKEN!.trim()}`, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "Super-Agent-TV-Feedback" },
      body: body && JSON.stringify(body),
    });
  }
  if (mode !== "cli") throw new Error("未配置反馈服务");
  signal.throwIfAborted();
  const child = Bun.spawn([process.env.SUPER_AGENT_REPORT_GH!.trim(), "api", "--hostname", "github.com", "--method", method,
    "--include", endpoint, ...(body ? ["--input", "-"] : [])], {
    stdin: body ? Buffer.from(JSON.stringify(body)) : "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, signal,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  const [output, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const response = output.match(/^HTTP\/[\d.]+ (\d{3})[^]*?\r?\n\r?\n([^]*)$/);
  if (!response || (exit !== 0 && Number(response[1]) < 400)) throw new Error("GitHub 请求失败");
  return new Response(response[2], { status: Number(response[1]) });
}

export async function canSubmitReport() {
  const result = await github("", AbortSignal.timeout(10000));
  if (!result.ok) return false;
  const info = await result.json() as { permissions?: { push?: boolean }; archived?: boolean };
  return !info.archived && info.permissions?.push === true;
}

export async function submitReport(log: string, screenshot: Buffer | null) {
  const signal = AbortSignal.timeout(30000);
  function request(path: string, body?: object, method?: string) {
    return github(`/git/${path}`, signal, body, method);
  }
  async function objectId(path: string, body?: object) {
    const result = await request(path, body);
    if (!result.ok) throw new Error("提交失败");
    const { sha } = await result.json() as { sha: string };
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("无效的提交结果");
    return sha;
  }
  const directory = `reports/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}`;
  const tree: Array<{ path: string; mode: string; type: string; content?: string; sha?: string }> = [
    { path: `${directory}/log.json`, mode: "100644", type: "blob", content: log },
  ];
  if (screenshot) {
    const sha = await objectId("blobs", { content: screenshot.toString("base64"), encoding: "base64" });
    tree.push({ path: `${directory}/error.png`, mode: "100644", type: "blob", sha });
  }
  // 首次建立独立历史。并发提交只允许快进，冲突时基于最新树重建一次。
  for (let attempt = 0; attempt < 2; attempt++) {
    const ref = await request(`ref/${branch}`);
    if (!ref.ok && ref.status !== 404) throw new Error("分支读取失败");
    const parent = ref.ok ? ((await ref.json()) as { object: { sha: string } }).object.sha : null;
    let baseTree: string | undefined;
    if (parent) {
      const commit = await request(`commits/${parent}`);
      if (!commit.ok) throw new Error("提交读取失败");
      baseTree = ((await commit.json()) as { tree: { sha: string } }).tree.sha;
      if (!baseTree) throw new Error("目录读取失败");
    }
    const root = await objectId("trees", { base_tree: baseTree, tree });
    const sha = await objectId("commits", { message: "新增应用错误反馈 [skip ci]", tree: root, parents: parent ? [parent] : [] });
    const result = parent ? await request(`refs/${branch}`, { sha, force: false }, "PATCH") : await request("refs", { ref: `refs/${branch}`, sha });
    if (result.ok) return;
    if (result.status !== 409 && result.status !== 422) break;
  }
  throw new Error("反馈分支写入失败");
}
