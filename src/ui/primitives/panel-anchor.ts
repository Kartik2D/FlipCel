export function anchorPanelBelowTrigger(panelEl: HTMLElement, triggerEl: HTMLElement) {
  const triggerRect = triggerEl.getBoundingClientRect();
  const gap = 10;
  const panelRect = panelEl.getBoundingClientRect();
  const topBar = document.getElementById("top-bar");
  const dockSide = topBar?.getAttribute("dock-side");

  if (dockSide === "left" || dockSide === "right") {
    let left =
      dockSide === "left"
        ? triggerRect.right + gap
        : triggerRect.left - panelRect.width - gap;
    left = Math.max(8, Math.min(left, window.innerWidth - panelRect.width - 8));
    const idealTop = triggerRect.top + triggerRect.height / 2 - panelRect.height / 2;
    const top = Math.max(8, Math.min(idealTop, window.innerHeight - panelRect.height - 8));
    panelEl.style.left = `${Math.round(left)}px`;
    panelEl.style.top = `${Math.round(top)}px`;
    panelEl.style.right = "auto";
    panelEl.style.bottom = "auto";
    return;
  }

  const idealLeft = triggerRect.left + triggerRect.width / 2 - panelRect.width / 2;
  const maxLeft = window.innerWidth - panelRect.width - 8;
  const clampedLeft = Math.max(8, Math.min(idealLeft, maxLeft));
  let top = triggerRect.bottom + gap;

  if (top + panelRect.height > window.innerHeight - 8) {
    top = Math.max(8, triggerRect.top - panelRect.height - gap);
  }

  panelEl.style.left = `${Math.round(clampedLeft)}px`;
  panelEl.style.top = `${Math.round(top)}px`;
  panelEl.style.right = "auto";
  panelEl.style.bottom = "auto";
}

export function raisePanelZIndex(panelEl: HTMLElement) {
  const allPanels = document.querySelectorAll<HTMLElement>("[data-panel]");
  let maxZIndex = 1000;
  allPanels.forEach((panel) => {
    const zIndex = parseInt(window.getComputedStyle(panel).zIndex || "1000", 10);
    if (zIndex > maxZIndex) maxZIndex = zIndex;
  });
  panelEl.style.zIndex = `${maxZIndex + 1}`;
}
