<template>
  <div class="ui">
    <p class="intro">让创作空间更合你的习惯，修改会自动保存。</p>

    <section v-if="isMobile" class="settingSection" aria-labelledby="mobileScaleTitle">
      <div class="settingHeader">
        <h3 id="mobileScaleTitle">界面缩放</h3>
        <span class="settingValue">{{ mobileScale }}%</span>
      </div>
      <p class="description">缩小后可显示更多内容，字体大小仍可单独调整。</p>
      <el-slider
        v-model="mobileScale"
        class="settingSlider"
        :min="50"
        :max="100"
        :step="5"
        :marks="{ 50: '50%', 75: '75%（默认）', 100: '100%' }"
        showStops
        aria-label="界面缩放"
        @change="value => typeof value === 'number' && updateUiSettings({ mobileScale: value })" />
    </section>

    <section class="settingSection" aria-labelledby="languageTitle">
      <h3 id="languageTitle"><icon-language :size="18" />语言</h3>
      <p class="description">界面语言立即生效，默认跟随电脑语言。</p>
      <languageSelect class="languageCards" />
    </section>

    <section class="settingSection" aria-labelledby="themeTitle">
      <h3 id="themeTitle">
        <icon-sun-moon :size="18" />
        外观模式
      </h3>
      <el-radio-group
        class="themeOptions"
        :modelValue="uiSettings.theme"
        aria-label="外观模式"
        @click="captureThemeClickPoint"
        @change="(value) => changeTheme(String(value))">
        <el-radio v-for="item in themes" :key="item.value" :value="item.value" :class="{ warmOption: item.value === 'warm' }" border>
          <span class="cardLabel">
            <span class="cardIconRow">
              <component :is="item.icon" :size="22" />
              <span v-if="item.value === 'warm'" class="warmSwatches" aria-hidden="true">
                <i class="swatchSurface" />
                <i class="swatchAccent" />
                <i class="swatchInk" />
              </span>
            </span>
            <strong>{{ item.label }}</strong>
            <small>{{ item.description }}</small>
          </span>
        </el-radio>
      </el-radio-group>
    </section>

    <section class="settingSection" aria-labelledby="canvasLayoutTitle">
      <h3 id="canvasLayoutTitle"><icon-layout-grid :size="18" />画布布局模式</h3>
      <canvasLayoutOptions :modelValue="generalSettings.canvasLayoutMode" aria-labelledby="canvasLayoutTitle"
        @update:modelValue="mode => updateGeneralSettings({ canvasLayoutMode: mode })" />
    </section>

    <section class="settingSection" aria-labelledby="colorTitle">
      <div class="settingHeader">
        <h3 id="colorTitle">
          <icon-palette :size="18" />
          主题颜色
        </h3>
        <span class="settingValue">{{ uiSettings.primaryColor.toUpperCase() }}</span>
      </div>
      <p class="description">用于按钮、选中状态与创作背景。</p>
      <div class="colorOptions">
        <el-button
          v-for="color in colors"
          :key="color.value"
          class="colorSwatch"
          circle
          :style="{ '--swatchColor': color.value }"
          :aria-label="color.label"
          :aria-pressed="uiSettings.primaryColor.toLowerCase() === color.value"
          :title="color.label"
          @click="updateUiSettings({ primaryColor: color.value })">
          <icon-check v-if="uiSettings.primaryColor.toLowerCase() === color.value" :size="18" />
        </el-button>
        <el-color-picker
          :modelValue="uiSettings.primaryColor"
          colorFormat="hex"
          aria-label="自定义主题颜色"
          @change="changeColor" />
        <span class="description">自定义</span>
      </div>
    </section>

    <section class="settingSection" aria-labelledby="fontTitle">
      <div class="settingHeader">
        <h3 id="fontTitle">
          <icon-text-size :size="18" />
          字体大小
        </h3>
        <span class="settingValue">{{ fontScale }}%</span>
      </div>
      <p class="description">统一调整界面、聊天和节点中的文字大小。</p>
      <el-slider
        v-model="fontScale"
        class="settingSlider"
        :min="85"
        :max="125"
        :step="5"
        :marks="{ 85: '较小', 100: '默认', 125: '较大' }"
        aria-label="字体大小"
        @change="(value) => typeof value === 'number' && updateUiSettings({ fontScale: value })" />
    </section>

    <section class="settingSection" aria-labelledby="radiusTitle">
      <div class="settingHeader">
        <h3 id="radiusTitle">
          <icon-border-radius :size="18" />
          界面圆角
        </h3>
        <span class="settingValue">{{ radius }} px</span>
      </div>
      <el-slider
        v-model="radius"
        class="settingSlider"
        :min="0"
        :max="16"
        :step="2"
        :marks="{ 0: '直角', 8: '默认', 16: '圆润' }"
        aria-label="界面圆角"
        @change="(value) => typeof value === 'number' && updateUiSettings({ radius: value })" />
    </section>

    <el-card class="appearancePreview" shadow="never">
      <div class="previewIcon">
        <img v-if="isWarmTheme" class="previewLogo" :src="brandLogoUrl" alt="" />
        <icon-sparkles v-else :size="20" />
      </div>
      <div class="previewText">
        <strong>Toonflow 每一个灵感，都值得被看见</strong>
        <p>{{ isWarmTheme ? "暖纸陶土、思源宋体与 SF Mono 代码字体的实际效果。" : "这是当前颜色、字体与圆角的实际效果。" }}</p>
      </div>
      <div class="previewBadges">
        <el-tag v-if="isWarmTheme" class="skillTag" effect="light">暖暖的很贴心</el-tag>
        <el-tag type="primary" effect="light">预览</el-tag>
      </div>
    </el-card>

    <div class="settingsFooter">
      <el-button :icon="IconRestore" @click="updateUiSettings({ ...defaultUiSettings, language: uiSettings.language, startupAnimation: uiSettings.startupAnimation })">恢复界面默认设置</el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watchEffect } from "vue";
import {
  IconSun,
  IconMoon,
  IconDeviceDesktop,
  IconMug,
  IconSunMoon,
  IconLayoutGrid,
  IconPalette,
  IconSparkles,
  IconCheck,
  IconRestore,
} from "@tabler/icons-vue";
import { brandLogoUrl, isWarmTheme } from "@/lib/appearance";
import { warmThemeConfig } from "@/lib/warmTheme";
import { defaultUiSettings, generalSettings, uiSettings, updateGeneralSettings, updateUiSettings, type UiTheme } from "@/stores/settings";
import { isMobile } from "@/lib/platform";
import canvasLayoutOptions from "@/components/canvasLayoutOptions.vue";
import languageSelect from "@/components/languageSelect.vue";

const mobileScale = ref(uiSettings.value.mobileScale);
const fontScale = ref(uiSettings.value.fontScale);
const radius = ref(uiSettings.value.radius);
watchEffect(() => {
  mobileScale.value = uiSettings.value.mobileScale;
  fontScale.value = uiSettings.value.fontScale;
  radius.value = uiSettings.value.radius;
});

const themes: { value: UiTheme; label: string; description: string; icon: typeof IconSun }[] = [
  { value: "light", label: "浅色", description: "明亮清晰", icon: IconSun },
  { value: "dark", label: "深色", description: "沉浸创作", icon: IconMoon },
  { value: "system", label: "跟随系统", description: "自动切换", icon: IconDeviceDesktop },
  { value: "warm", label: "暖暖的很贴心", description: "暖纸陶土", icon: IconMug },
];
const colors = [
  { value: "#409eff", label: "天空蓝" },
  { value: "#da7756", label: "陶土暖橘" },
  { value: "#6366f1", label: "鸢尾紫" },
  { value: "#a855f7", label: "薰衣紫" },
  { value: "#e34b83", label: "蔷薇粉" },
  { value: "#e89524", label: "琥珀橙" },
  { value: "#18a17c", label: "松石绿" },
];
let previousPrimaryColor = defaultUiSettings.primaryColor;
function changeColor(value: string | null) {
  if (value) updateUiSettings({ primaryColor: value });
}

// ACT: 圆心固定用视口中心，实际点击坐标由 captureThemeClickPoint 在 change 前写入。
let themeClickPoint = { x: innerWidth / 2, y: innerHeight / 2 };
function captureThemeClickPoint(event: MouseEvent) {
  themeClickPoint = { x: event.clientX, y: event.clientY };
}
function applyTheme(value: UiTheme) {
  const currentTheme = uiSettings.value.theme;
  const currentColor = uiSettings.value.primaryColor;
  const warmAccent = warmThemeConfig.theme.accent;
  if (value === "warm") {
    if (currentTheme !== "warm" && currentColor.toLowerCase() !== warmAccent) previousPrimaryColor = currentColor;
    updateUiSettings({ theme: value, primaryColor: warmAccent });
    return;
  }
  if (currentTheme === "warm" && currentColor.toLowerCase() === warmAccent) {
    updateUiSettings({ theme: value, primaryColor: previousPrimaryColor });
    return;
  }
  updateUiSettings({ theme: value });
}
function changeTheme(value: string) {
  if (value !== "light" && value !== "dark" && value !== "system" && value !== "warm") return;
  const { x, y } = themeClickPoint;
  const root = document.documentElement;
  root.style.setProperty("--themeX", `${x}px`);
  root.style.setProperty("--themeY", `${y}px`);
  root.style.setProperty("--themeR", `${Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))}px`);
  if (!document.startViewTransition) {
    applyTheme(value);
    return;
  }
  document.startViewTransition(async () => {
    applyTheme(value);
    await nextTick();
  });
}
</script>

<style lang="scss" scoped>
.ui {
  display: flex;
  flex-direction: column;
  gap: 24px;

  .intro,
  .description {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 13px;
    line-height: 1.6;
  }

  .settingSection {
    min-width: 0;

    h3 {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 0 0 12px;
      color: var(--el-text-color-primary);
      font-size: 14px;
      font-weight: 600;
    }

    .settingHeader {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;

      h3 {
        margin-bottom: 6px;
      }
      .settingValue {
        color: var(--el-text-color-secondary);
        font-size: 12px;
        font-variant-numeric: tabular-nums;
      }
    }

    .languageCards { margin-top: 14px; }

    .themeOptions {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      width: 100%;

      :deep(.el-radio) {
        height: auto;
        margin: 0;
        padding: 14px 10px;
        align-items: flex-start;
        background: var(--el-fill-color-extra-light);

        &.is-checked {
          background: var(--el-color-primary-light-9);
        }
        &.warmOption {
          border-color: color-mix(in srgb, #da7756 36%, var(--el-border-color-light));

          &.is-checked {
            background: color-mix(in srgb, #da7756 12%, #f5f3ee);
            border-color: #da7756;
          }
        }
        .el-radio__input {
          margin-top: 4px;
        }
        .el-radio__label {
          flex: 1;
          min-width: 0;
          padding-left: 8px;
        }
      }

      .cardLabel {
        display: flex;
        flex-direction: column;
        gap: 8px;
        white-space: normal;

        .cardIconRow {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
        }

        .warmSwatches {
          display: inline-flex;
          align-items: center;
          gap: 3px;

          i {
            display: block;
            width: 8px;
            height: 8px;
            border-radius: 50%;
            border: 1px solid rgb(29 27 22 / 18%);
          }
          .swatchSurface { background: #f5f3ee; }
          .swatchAccent { background: #da7756; }
          .swatchInk { background: #1d1b16; }
        }

        strong {
          font-size: 13px;
          font-weight: 500;
        }
        small {
          color: var(--el-text-color-secondary);
          font-size: 12px;
        }
      }
    }

    .colorOptions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      margin-top: 14px;

      .colorSwatch {
        width: 30px;
        height: 30px;
        margin: 0;
        border: 0;
        color: #fff;
        background: var(--swatchColor);

        &[aria-pressed="true"] {
          outline: 2px solid var(--swatchColor);
          outline-offset: 3px;
        }
        &:focus-visible {
          outline: 2px solid var(--el-text-color-primary);
          outline-offset: 3px;
        }
      }
    }

    .settingSlider {
      width: calc(100% - 48px);
      margin: 10px 24px 20px;

      :deep(.el-slider__stop) {
        background-color: var(--el-text-color-secondary);
        box-shadow: 0 0 0 1px var(--el-bg-color-overlay);
      }
    }
  }

  .appearancePreview {
    background: var(--el-fill-color-extra-light);

    :deep(.el-card__body) {
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 18px;
    }
    .previewIcon {
      display: grid;
      place-items: center;
      flex-shrink: 0;
      width: 40px;
      height: 40px;
      border-radius: var(--el-border-radius-base);
      background: var(--el-color-primary-light-9);
      color: var(--el-color-primary);

      .previewLogo {
        width: 26px;
        height: 26px;
        object-fit: contain;
      }
    }
    .previewBadges {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;

      .skillTag {
        --el-tag-bg-color: color-mix(in srgb, var(--ui-skill-color, #cc7d5e) 14%, var(--el-bg-color));
        --el-tag-border-color: color-mix(in srgb, var(--ui-skill-color, #cc7d5e) 36%, transparent);
        --el-tag-text-color: var(--ui-skill-color, #cc7d5e);
      }
    }
    .previewText {
      flex: 1;
      min-width: 0;
      strong {
        font-size: 15px;
        font-weight: 500;
        color: var(--el-text-color-primary);
      }
      p {
        margin: 6px 0 0;
        color: var(--el-text-color-secondary);
        font-size: 12px;
        line-height: 1.6;
      }
    }
  }

  .settingsFooter {
    display: flex;
    justify-content: flex-end;
  }

  @media (max-width: 960px) {
    .settingSection .themeOptions {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 700px) {
    .settingSection .themeOptions {
      grid-template-columns: 1fr;
      .cardLabel {
        flex-direction: row;
        align-items: center;
        flex-wrap: wrap;
      }
    }
    .appearancePreview {
      :deep(.el-card__body) {
        flex-wrap: wrap;
        padding: 12px;
      }
    }
  }
}
</style>
