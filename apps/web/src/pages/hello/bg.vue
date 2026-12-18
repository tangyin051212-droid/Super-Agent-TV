<template>
  <div ref="stage" class="bgArt" aria-hidden="true">
    <video
      ref="backdropVideo"
      class="blurBackdrop"
      :src="helloVideoUrl"
      autoplay
      loop
      muted
      playsinline
      preload="auto"
      disablepictureinpicture
    />
    <video
      ref="mainVideo"
      class="foregroundVideo"
      :src="helloVideoUrl"
      autoplay
      loop
      muted
      playsinline
      preload="auto"
      disablepictureinpicture
      @play="syncBackdrop"
      @timeupdate="syncBackdrop"
    />
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import helloVideoUrl from "@/assets/helloVideo.mp4";

const stage = ref<HTMLDivElement>();
const backdropVideo = ref<HTMLVideoElement>();
const mainVideo = ref<HTMLVideoElement>();
const events = new AbortController();
let reducedMotion: MediaQueryList;
let resizeObserver: ResizeObserver;
let visible = true;

function syncBackdrop() {
  const main = mainVideo.value;
  const backdrop = backdropVideo.value;
  if (!main || !backdrop) return;
  if (backdrop.readyState >= 1 && Math.abs(backdrop.currentTime - main.currentTime) > 0.2) {
    backdrop.currentTime = main.currentTime;
  }
  if (!main.paused && backdrop.paused) {
    void backdrop.play().catch(() => {});
  }
}

function syncPlayback() {
  const videos = [mainVideo.value, backdropVideo.value].filter((video): video is HTMLVideoElement => !!video);
  const shouldPlay = visible && !document.hidden && !reducedMotion?.matches;
  for (const video of videos) {
    video.muted = true;
    if (shouldPlay) {
      void video.play().catch(() => {});
    } else {
      video.pause();
    }
  }
  if (shouldPlay) syncBackdrop();
}

onMounted(() => {
  reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const options = { signal: events.signal };
  const container = stage.value;
  if (container) {
    const updateVisibility = () => {
      const bounds = container.getBoundingClientRect();
      visible = bounds.width > 0 && bounds.height > 0;
      syncPlayback();
    };
    resizeObserver = new ResizeObserver(updateVisibility);
    resizeObserver.observe(container);
    updateVisibility();
  }
  document.addEventListener("visibilitychange", syncPlayback, options);
  reducedMotion.addEventListener("change", syncPlayback, options);
});

onUnmounted(() => {
  events.abort();
  resizeObserver?.disconnect();
  mainVideo.value?.pause();
  backdropVideo.value?.pause();
});
</script>

<style lang="scss" scoped>
.bgArt {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  container-type: size;
  overflow: hidden;
  background: #100c22;
  pointer-events: none;

  .blurBackdrop {
    position: absolute;
    inset: 0;
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    transform: scale(1.16);
    filter: blur(28px) brightness(0.76) saturate(1.18);
  }

  .foregroundVideo {
    position: relative;
    z-index: 1;
    display: block;
    width: min(100cqw, calc(100cqh * 16 / 9));
    aspect-ratio: 16 / 9;
    object-fit: cover;
    box-shadow: 0 20px 56px rgba(6, 4, 18, 0.45);
  }
}
</style>
