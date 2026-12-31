<template>
  <div class="shortcutsPanel">
    <canvasShortcuts />
    <freeCanvasShortcuts />
  </div>
</template>

<script setup lang="ts">
import canvasShortcuts from "../canvasShortcuts.vue";
import freeCanvasShortcuts from "../freeCanvasShortcuts.vue";
</script>

<style lang="scss" scoped>
.shortcutsPanel {
  display: flex;
  flex-direction: column;
  gap: 28px;
  padding: 0 4px 8px;
}
</style>
