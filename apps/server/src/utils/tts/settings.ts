import conf from "@/utils/conf";
import { getTtsSettings, type TtsSettings } from "@/utils/localModel/audio/tts";

/** 只合并传入字段，保留其余语音配置。 */
export async function saveSettingsPatch(patch: Partial<TtsSettings>): Promise<TtsSettings> {
  const current = getTtsSettings();
  const next: TtsSettings = {
    baseUrl: patch.baseUrl ?? current.baseUrl,
    serverPath: patch.serverPath ?? current.serverPath,
    modelPath: patch.modelPath ?? current.modelPath,
    voicesDir: patch.voicesDir ?? current.voicesDir,
    autoStart: patch.autoStart ?? current.autoStart,
  };
  const settings = conf.get("settings", {});
  conf.set("settings", { ...settings, tts: next });
  return next;
}
