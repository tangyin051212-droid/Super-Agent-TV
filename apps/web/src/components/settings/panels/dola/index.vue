<template>
  <doubaoPanel :visible="visible" platform="dola" />
</template>

<script setup lang="ts">
import doubaoPanel from "../doubao/index.vue";

withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });
</script>
