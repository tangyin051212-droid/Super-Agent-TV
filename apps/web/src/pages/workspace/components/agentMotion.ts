// Remotion 4.0.550 spring({ fps: 120, durationInFrames: 42, durationRestThreshold: 0.005,
// config: { stiffness: 200, damping: 26 } })，每帧除以末帧值。离线采样，不在 Vue 中加载 React。
const progress = [
  0, 0.00907, 0.03333, 0.06889, 0.11258, 0.16179, 0.2144, 0.26875, 0.32348, 0.37757, 0.43022,
  0.48085, 0.52904, 0.57451, 0.61709, 0.65671, 0.69334, 0.72704, 0.75788, 0.78598, 0.81148, 0.83453,
  0.85529, 0.87391, 0.89056, 0.9054, 0.91858, 0.93026, 0.94057, 0.94965, 0.95761, 0.96458, 0.97065,
  0.97593, 0.98051, 0.98447, 0.98787, 0.99079, 0.99328, 0.99541, 0.99721, 0.99873, 1,
];

export function createAgentMotion(panel: HTMLElement, button: HTMLButtonElement, open: boolean) {
  const from = button.getBoundingClientRect();
  const to = panel.getBoundingClientRect();
  if (!from.width || !from.height || !to.width || !to.height) return [];

  const dx = from.left + from.width / 2 - to.left - to.width / 2;
  const dy = from.top + from.height / 2 - to.top - to.height / 2;
  const radius = getComputedStyle(panel).borderRadius;
  const travel = Math.hypot(dx, dy, (to.width - from.width) / 2, (to.height - from.height) / 2);
  const timing = { duration: open ? 350 : 270, direction: open ? "normal" : "reverse", fill: "both" } as const;
  const animations = [
    panel.animate(progress.map((p, index) => {
      const remaining = 1 - p;
      const scaleX = p + remaining * from.width / to.width;
      const scaleY = p + remaining * from.height / to.height;
      // 由相邻采样估算速度，只在快速移动段模糊，首尾保持清晰。
      const speed = index && index < progress.length - 1 ? (progress[index + 1]! - progress[index - 1]!) / 2 : 0;
      return {
        transform: `translate3d(${dx * remaining}px, ${dy * remaining}px, 0) scale(${scaleX}, ${scaleY})`,
        opacity: Math.min(1, p * 4),
        clipPath: `inset(0 round calc(${radius} + ${50 * Math.max(0, 1 - p * 3) ** 3}%))`,
        filter: `blur(${Math.min(6, speed * travel * 0.16)}px)`,
      };
    }), timing),
    button.animate(progress.map(p => ({ opacity: Math.max(0, 1 - p * 5), scale: 1 + Math.min(p, 0.2) * 0.6 })), timing),
  ];

  // 停靠时只移动工具栏，画布在面板覆盖右侧后再一次性改宽，避免逐帧触发画布布局。
  const workspace = button.closest(".workspacePage");
  if (workspace && panel.classList.contains("docked")) {
    const tools = workspace.querySelectorAll(".panelSwitcher, .cornerSearch, .workspacePage:not(.sideToolbar) .toolMenu, .canvasControlsPanel.center");
    for (const tool of tools) {
      const shift = tool.classList.contains("cornerSearch") ? to.width : to.width / 2;
      animations.push(tool.animate(progress.map(p => ({ translate: `${-p * shift}px` })), timing));
    }
  }
  return animations;
}
