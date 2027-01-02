import { css } from "lit";

export const timelinePanelStyles = css`
  :host {
    --frame-cell-w: 20px;
  }

  .timeline-actions {
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    width: var(--layers-side-width, 168px);
    flex: 0 0 auto;
    gap: 6px;
    min-width: 0;
  }

  .timeline-layer-actions {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 2px;
    flex: 0 0 auto;
  }

  .layer-add-split {
    display: inline-flex;
    align-items: stretch;
    border-radius: 4px;
    overflow: hidden;
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    height: var(--layers-control-size);
  }

  .layer-add-split .layer-add-main,
  .layer-add-split .layer-add-caret {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    padding: 0;
    margin: 0;
    background: transparent;
    color: var(--flipcel-text-muted, #888);
    cursor: pointer;
    height: 100%;
    -webkit-tap-highlight-color: transparent;
  }

  .layer-add-split .layer-add-main {
    width: var(--layers-control-size);
  }

  .layer-add-split .layer-add-caret {
    width: 12px;
    border-left: 1px solid color-mix(in srgb, var(--block-border, #555) 28%, transparent);
  }

  .layer-add-split .layer-add-main:hover,
  .layer-add-split .layer-add-caret:hover {
    background: color-mix(in srgb, var(--flipcel-text-primary, #fff) 10%, transparent);
    color: var(--flipcel-text-primary, #f0f0f0);
  }

  .timeline-keyframe-actions {
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: flex-end;
    gap: 2px;
    flex: 0 1 auto;
    min-width: 0;
    margin-left: auto;
  }

  .timeline-actions .tl-btn {
    min-width: var(--layers-control-size);
    width: var(--layers-control-size);
    padding: 0;
    font-size: 10px;
    letter-spacing: -0.02em;
  }

  .timeline-actions .tl-btn svg {
    display: block;
  }

  /* ---- Timeline (Flash-style frames grid merged into the layer rows) ---- */

  .tl-btn {
    min-width: 24px;
    height: var(--layers-control-size);
    padding: 0 5px;
    border: none;
    border-radius: 4px;
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    color: var(--flipcel-text-muted, #666);
    font: inherit;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    -webkit-tap-highlight-color: transparent;
  }

  .tl-btn:hover {
    filter: brightness(0.95);
  }

  .tl-btn.on {
    background: var(--flipcel-accent, var(--panel-accent, #4a6fb5));
    color: var(--flipcel-accent-contrast, #ffffff);
  }

  /* Two real columns: a fixed name/controls column and a frames column
     that is the only horizontal scroller. Vertical scrolling happens in
     .layer-scroll and moves both columns together. Wheel + one-finger
     touch pan on the wrap apply both axes; long-press starts selection.
     The wrap is the positioning context for the guttered vertical scrollbar. */
  .layer-scroll-wrap {
    position: relative;
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    touch-action: none;
    --scrollbar-size: 8px;
    --scrollbar-gutter: calc(var(--scrollbar-size) + 8px);
  }

  .layer-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: none;
  }

  .layer-scroll[data-vscroll-gutter] {
    padding-right: var(--scrollbar-gutter);
  }

  .layers-vscroll {
    position: absolute;
    top: 0;
    bottom: 0;
    right: 0;
    z-index: 3;
  }

  .layers-body {
    display: flex;
    flex-direction: row;
    align-items: flex-start;
    gap: 4px;
    min-width: 0;
  }

  .side-column {
    display: flex;
    flex-direction: column;
    width: var(--layers-side-width, 168px);
    flex: 0 0 auto;
    padding: 4px 0;
  }

  /* Shared shaded inset group enclosing all layer frame tracks. */
  .frames-group {
    flex: 1 1 auto;
    min-width: 0;
    box-sizing: border-box;
    padding: 4px;
    border-radius: var(--flipcel-content-radius, 5px);
    background: var(
      --flipcel-panel-inset-bg,
      color-mix(
        in srgb,
        var(--flipcel-panel-depth, #d4d4d4) 45%,
        var(--block-face-bg, var(--flipcel-panel-surface, #ffffff))
      )
    );
  }

  .frames-viewport {
    width: 100%;
    min-width: 0;
    overflow-x: auto;
    overflow-y: hidden;
    overscroll-behavior: none;
    /* Native scrollbar is replaced by .frames-scrollbar in the panel footer. */
    scrollbar-width: none;
    -ms-overflow-style: none;
  }

  .frames-viewport::-webkit-scrollbar {
    display: none;
  }

  /* Positioning context for the playhead so it scrolls with the frames.
     --playhead-f is updated imperatively on scrub/playback (no Lit rebuild). */
  .frames-content {
    position: relative;
    width: max-content;
    min-width: 100%;
    --playhead-f: 0;
  }

  .strip-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: max-content;
    min-width: 100%;
  }

  .strip-row {
    display: flex;
    align-items: center;
    height: var(--layers-row-size, var(--layers-control-size));
    width: max-content;
    min-width: 100%;
    flex: 0 0 auto;
  }

  .strip-row.hidden .frame-cell,
  .strip-row.hidden .audio-clip {
    filter: saturate(0.25) brightness(0.72);
  }

  .strip-row.hidden .span-pill,
  .strip-row.hidden .span-dot {
    opacity: 0.35;
  }

  /* Two stacked layers: frame squares underneath, span overlay on top. */
  .frame-strip {
    position: relative;
    flex: 0 0 auto;
  }

  .frame-cells {
    display: flex;
    flex-direction: row;
    align-items: center;
  }

  .frame-cell,
  .ruler-cell {
    width: var(--frame-cell-w, 15px);
    flex: 0 0 var(--frame-cell-w, 15px);
    box-sizing: border-box;
  }

  /* Flat cells: each frame is its own rounded rect separated by a tiny
     gap. The margins keep the --frame-cell-w pitch so the ruler and span
     overlay stay aligned. */
  .frame-cell {
    width: calc(var(--frame-cell-w, 15px) - 2px);
    flex: 0 0 calc(var(--frame-cell-w, 15px) - 2px);
    height: calc(var(--layers-row-size, var(--layers-control-size)) - 2px);
    padding: 0;
    margin: 0 1px;
    border: none;
    border-radius: 3px;
    background: var(--flipcel-timeline-cell-bg, var(--block-depth-color, var(--flipcel-panel-depth)));
    cursor: pointer;
    touch-action: none;
    -webkit-tap-highlight-color: transparent;
  }

  .frame-cell.in-selection {
    cursor: grab;
  }

  .frame-cell:hover {
    filter: brightness(0.92);
  }

  /* Span overlay: a dot per single-frame keyframe (hollow when blank),
     a pill per held span. Positioned by --f (start frame) / --len
     (frames). Clicks fall through to the cells underneath. */
  .span-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
    /* Above .frame-selection so keyframe markers stay readable on a range tint. */
    z-index: 2;
  }

  .span-pill {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    left: calc(var(--f) * var(--frame-cell-w, 15px) + 3px);
    width: calc(var(--len) * var(--frame-cell-w, 15px) - 6px);
    min-width: 2px;
    height: 6px;
    border-radius: 999px;
    background: var(--block-border, #555555);
    box-shadow: 0 0 0 1px var(--flipcel-panel-surface, #ffffff);
  }

  .span-dot {
    position: absolute;
    top: 50%;
    left: calc((var(--f) + 0.5) * var(--frame-cell-w, 15px));
    transform: translate(-50%, -50%);
    width: 6px;
    height: 6px;
    border-radius: 50%;
    box-sizing: border-box;
    border: 1.5px solid var(--block-border, #555555);
    box-shadow: 0 0 0 1px var(--flipcel-panel-surface, #ffffff);
  }

  /* Single-frame keyframe: filled dot instead of a crammed pill. */
  .span-dot--filled {
    background: var(--block-border, #555555);
  }

  .strip-row.active .span-pill {
    background: var(--flipcel-accent, #4a6fb5);
  }

  .strip-row.active .span-dot {
    border-color: var(--flipcel-accent, #4a6fb5);
  }

  .strip-row.active .span-dot--filled {
    background: var(--flipcel-accent, #4a6fb5);
  }

  .strip-row.symbol-layer .span-pill,
  .strip-row.symbol-layer .span-dot--filled {
    background: var(--flipcel-symbol-accent, #6b5cff);
  }

  .strip-row.symbol-layer .span-dot {
    border-color: var(--flipcel-symbol-accent, #6b5cff);
  }

  /* Classic tween: arrow toward the next pose. Unpaired tweens stay dashed. */
  .span-pill.span-pill--tween {
    height: 8px;
    background: var(--flipcel-symbol-accent, #6b5cff);
    clip-path: polygon(0 0, calc(100% - 8px) 0, 100% 50%, calc(100% - 8px) 100%, 0 100%);
  }

  .span-pill.span-pill--tween-broken,
  .span-dot.span-dot--tween-broken {
    background: transparent;
    border: 1.5px dashed var(--flipcel-symbol-accent, #6b5cff);
    box-shadow: none;
  }

  .strip-row.active .span-pill.span-pill--tween {
    background: var(--flipcel-symbol-accent, #6b5cff);
  }

  /* Drag-selected frame range: accent box over the strip, positioned with
     the same --f / --len technique as .span-pill. Shifted live while the
     block is being dragged to a new time. */
  .frame-selection {
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc(var(--f) * var(--frame-cell-w, 15px) + 1px);
    width: calc(var(--len) * var(--frame-cell-w, 15px) - 2px);
    border-radius: 4px;
    z-index: 1;
    background: color-mix(
      in srgb,
      var(--flipcel-timeline-selection-bg, var(--flipcel-accent, #4a6fb5)) 38%,
      transparent
    );
    box-shadow: inset 0 0 0 2px var(--flipcel-accent, #4a6fb5);
    /* Clicks pass through to cells; tapping inside the range reopens the popup. */
    pointer-events: none;
    transform-origin: center center;
  }

  /* Long-press armed: stronger overshoot than panel show. */
  .frame-selection.hold-pop {
    animation: frame-selection-hold-pop var(--flipcel-motion-overshoot-duration, 420ms)
      cubic-bezier(0.18, 2.8, 0.32, 1) both;
  }

  @keyframes frame-selection-hold-pop {
    0% {
      transform: scale(0.55);
      opacity: 0;
    }
    100% {
      transform: scale(1);
      opacity: 1;
    }
  }

  .frame-selection.moving {
    opacity: 0.75;
  }

  .frame-selection.duplicating {
    background: color-mix(
      in srgb,
      var(--flipcel-timeline-selection-bg, var(--flipcel-accent, #4a6fb5)) 28%,
      transparent
    );
    box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--flipcel-accent, #4a6fb5) 70%, transparent);
    border: 1px dashed var(--flipcel-accent, #4a6fb5);
  }

  /* Quick actions for a selected frame range (duplicate / reverse / delete). */
  .frame-actions-fixed {
    position: fixed;
    z-index: 2100;
    transform: translate(-50%, -100%);
    pointer-events: auto;
    font-family: var(--flipcel-font, system-ui, sans-serif);
    animation: frame-actions-pop-in 180ms cubic-bezier(0.34, 1.25, 0.64, 1) both;
  }

  @keyframes frame-actions-pop-in {
    0% { transform: translate(-50%, calc(-100% + 4px)) scale(0.85); opacity: 0; }
    100% { transform: translate(-50%, -100%) scale(1); opacity: 1; }
  }

  .frame-actions-shell {
    background: var(--flipcel-panel-depth, #bcbcbc);
    border: var(--flipcel-block-border-width, 0px) solid var(--flipcel-panel-border, #555555);
    border-radius: var(--flipcel-block-radius);
    padding: 0;
    box-shadow: var(--flipcel-shadow-panel, 0 0 10px rgba(5, 0, 0, 0.3));
    overflow: hidden;
  }

  .frame-actions-face {
    background: var(--flipcel-panel-surface, rgba(255, 253, 249, 0.94));
    border-radius: calc(
      var(--flipcel-block-radius) - var(--flipcel-block-border-width, 0px)
    );
    padding: 4px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    max-width: min(440px, calc(100vw - 16px));
  }

  .frame-action-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    min-height: 28px;
    padding: 5px 8px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--flipcel-text-primary, #1a1a1a);
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    touch-action: none;
  }

  .frame-action-btn.draggable {
    cursor: grab;
  }

  .frame-action-btn:hover {
    background: var(--flipcel-accent-muted, rgba(77, 115, 215, 0.28));
  }

  .frame-action-btn.negative {
    color: var(--flipcel-negative, #af5b5b);
  }

  .frame-action-btn.negative:hover {
    background: var(--flipcel-panel-active-negative, rgba(255, 122, 122, 0.58));
  }

  .frame-action-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
    pointer-events: none;
  }

  .frame-action-btn.active {
    background: var(--flipcel-accent, #4a6fb5);
    color: #fff;
  }

  .frame-action-btn.active:hover {
    background: color-mix(in srgb, var(--flipcel-accent, #4a6fb5) 88%, #000);
    color: #fff;
  }

  .frame-action-drag-hint {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: -0.04em;
    opacity: 0.55;
  }

  /* Compact icon-only button inside floating frame actions bar */
  .frame-action-btn.icon-only {
    min-width: 28px;
    padding: 5px 6px;
  }

  .frame-action-btn svg {
    display: block;
  }

  /* Shared vertical dropdown menu (Layer menu, Add Layer, Timeline options, Frame overflow) */
  .tl-popover-menu {
    position: fixed;
    z-index: 2200;
    pointer-events: auto;
    font-family: var(--flipcel-font, system-ui, sans-serif);
    font-size: 12px;
    font-weight: 500;
    min-width: 152px;
    max-width: 220px;
    animation: frame-actions-pop-in 150ms cubic-bezier(0.34, 1.25, 0.64, 1) both;
  }

  .tl-popover-menu .frame-actions-face {
    flex-direction: column;
    align-items: stretch;
    justify-content: flex-start;
    flex-wrap: nowrap;
    gap: 1px;
    padding: 4px;
  }

  .tl-menu-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    min-height: 26px;
    padding: 4px 8px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--flipcel-text-primary, #1a1a1a);
    font: inherit;
    font-size: 12px;
    font-weight: 500;
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
    box-sizing: border-box;
    transition: background 80ms ease;
  }

  .tl-menu-item-left {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .tl-menu-item-left svg {
    display: block;
    flex: 0 0 auto;
    opacity: 0.8;
  }

  .tl-menu-item:hover:not(:disabled) {
    background: var(--flipcel-accent-muted, rgba(77, 115, 215, 0.25));
  }

  .tl-menu-item:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .tl-menu-item.negative {
    color: var(--flipcel-negative, #af5b5b);
  }

  .tl-menu-item.negative:hover:not(:disabled) {
    background: var(--flipcel-panel-active-negative, rgba(255, 122, 122, 0.48));
  }

  .tl-menu-check {
    display: inline-flex;
    align-items: center;
    color: var(--flipcel-accent, #4a6fb5);
  }

  .tl-menu-divider {
    height: 1px;
    margin: 3px 6px;
    background: color-mix(in srgb, var(--flipcel-text-primary, #888) 14%, transparent);
  }

  /* Overflow popover anchored directly above/below the frame-actions bar */
  .frame-actions-overflow {
    margin-bottom: 4px;
    min-width: 164px;
  }

  .frame-actions-overflow .frame-actions-face {
    flex-direction: column;
    align-items: stretch;
    justify-content: flex-start;
    flex-wrap: nowrap;
    gap: 1px;
    padding: 4px;
  }

  /* Selection-attached grab ear (fixed ergonomic size, decoupled from cell width) */
  .frame-selection-grab-ear {
    position: absolute;
    top: -3px;
    bottom: -3px;
    right: -11px;
    width: 14px;
    padding: 0;
    border: none;
    border-radius: 0 5px 5px 0;
    background: var(--flipcel-accent, #5a74d8);
    color: var(--flipcel-accent-contrast, #ffffff);
    cursor: ew-resize;
    pointer-events: auto;
    touch-action: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.28);
    z-index: 7;
    transition: transform 90ms ease, filter 90ms ease;
  }

  .frame-selection-grab-ear::before {
    content: "";
    width: 2px;
    height: 10px;
    border-radius: 1px;
    background: currentColor;
    opacity: 0.9;
  }

  .frame-selection-grab-ear:hover,
  .frame-selection-grab-ear.active {
    filter: brightness(1.12);
    transform: scaleX(1.1);
  }

  @media (pointer: coarse) {
    .frame-selection-grab-ear {
      width: 22px;
      right: -18px;
      top: -4px;
      bottom: -4px;
    }
  }

  .span-pill.resizing-hold,
  .span-dot.resizing-hold {
    filter: brightness(1.22);
    box-shadow: 0 0 0 1px var(--flipcel-accent, #5a74d8);
  }

  /* Compact Hold stepper (− [Nf] +) inside Frame Actions popover */
  .hold-stepper {
    display: inline-flex;
    align-items: center;
    border-radius: 6px;
    background: color-mix(in srgb, var(--flipcel-text-primary, #1a1a1a) 7%, transparent);
    overflow: hidden;
    height: 28px;
  }

  .hold-stepper-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 28px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--flipcel-text-primary, #1a1a1a);
    font: inherit;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    transition: background 80ms ease;
  }

  .hold-stepper-btn:hover:not(:disabled) {
    background: var(--flipcel-accent-muted, rgba(77, 115, 215, 0.25));
  }

  .hold-stepper-btn:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .hold-stepper-val {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 28px;
    height: 28px;
    padding: 0 3px;
    font-size: 11px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: var(--flipcel-text-primary, #1a1a1a);
    cursor: ew-resize;
    touch-action: none;
    user-select: none;
  }

  /* Zoom-adaptive overview density: drop inner cell grid clutter when zoomed way out */
  .frames-content.compact-frames .frame-cell {
    box-shadow: none;
    border-color: transparent;
  }

  /* Edit Multiple Frames: keep the range tint unmistakably accented while on. */
  .frame-selection.emf-on {
    background: color-mix(
      in srgb,
      var(--flipcel-accent, #4a6fb5) 34%,
      transparent
    );
    box-shadow:
      inset 0 0 0 2px var(--flipcel-accent, #4a6fb5),
      0 0 0 1px color-mix(in srgb, var(--flipcel-accent, #4a6fb5) 70%, transparent);
  }

  /* Move preview: the departing artwork fades in place while a ghost of
     the would-be frames travels with the selection box. */
  .span-pill.moving-out,
  .span-dot.moving-out {
    opacity: 0.25;
  }

  .span-pill.reverse-hidden,
  .span-dot.reverse-hidden {
    opacity: 0;
  }

  /* Reverse preview: spin keyframe markers 180° around the selection center. */
  .reverse-overlay {
    z-index: 6;
  }

  .reverse-spin {
    position: absolute;
    top: 50%;
    left: calc(var(--pivot-f) * var(--frame-cell-w, 15px));
    width: 0;
    height: 0;
    transform: rotate(0deg);
    animation: timeline-reverse-spin 480ms
      var(--flipcel-motion-bounce-easing, cubic-bezier(0.34, 1.25, 0.64, 1)) forwards;
  }

  @keyframes timeline-reverse-spin {
    to {
      transform: rotate(180deg);
    }
  }

  .reverse-spin .span-dot,
  .reverse-spin .span-pill {
    position: absolute;
    top: 0;
    left: calc((var(--center-f) + 0.5 - var(--pivot-f)) * var(--frame-cell-w, 15px));
  }

  .reverse-spin .span-dot {
    transform: translate(-50%, -50%);
  }

  .reverse-spin .span-pill {
    width: calc(var(--len) * var(--frame-cell-w, 15px) - 6px);
    height: 6px;
    transform: translate(-50%, -50%);
  }

  .frame-selection.reversing {
    opacity: 0;
  }

  .ghost-overlay {
    opacity: 0.6;
  }

  /* ---- Playhead: vertical line over the current frame ---- */

  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc((var(--playhead-f, 0) + 0.5) * var(--frame-cell-w, 15px));
    width: 0;
    z-index: 4;
    pointer-events: none;
  }

  .playhead::before {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: -1px;
    width: 2px;
    border-radius: 1px;
    background: var(--flipcel-playhead, #f2c14e);
    opacity: 0.85;
  }

  /* ---- Timeline strip: frame numbers + tags + playhead flag ----
     Fixed strip above the frames column. Horizontal scrollbar lives in
     the panel footer (see layers-panel footer styles). Tags share the
     same dark scrubber bed as the frame numbers. */
  /* Row holding the add/delete layer buttons (in the name-column slot)
     and the timeline strip next to them, over the frames column. */
  .timeline-row {
    position: relative;
    z-index: 2;
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 4px;
    flex: 0 0 auto;
    min-width: 0;
    overflow: visible;
  }

  .timeline-strip {
    position: relative;
    height: 19px;
    flex: 1 1 auto;
    min-width: 0;
    margin: 0 4px;
    overflow: visible;
    /* Clip left/right so a scrolled-away playhead can't paint over the
       layer buttons, but expand top/bottom so the flag can overhang. Also
       let the sides out by the flag's overhang past a frame cell (0 in big
       mode, where cell == flag; 2px in mini) so the flag at frame 0 / the
       last frame isn't cut. */
    --playhead-flag-w: 16px;
    --playhead-side-overhang: max(
      0px,
      calc((var(--playhead-flag-w) - var(--frame-cell-w, 15px)) / 2)
    );
    clip-path: inset(-2px calc(-1 * var(--playhead-side-overhang)));
    border-radius: 5px;
    /* Dark track behind frame numbers / tags / scrubber. */
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    touch-action: none;
    cursor: pointer;
  }

  /* Custom slim horizontal scrollbar in panel footer (aligned like .timeline-strip). */
  .view-range-bar {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
    height: 10px;
    margin: 0 4px;
    border-radius: 999px;
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    touch-action: none;
    cursor: pointer;
    overflow: hidden;
  }

  .view-range-thumb {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 100%;
    min-width: 20px;
    border-radius: 999px;
    background: color-mix(
      in srgb,
      var(--block-border, var(--flipcel-panel-border, #8a8a8a)) 55%,
      transparent
    );
    box-sizing: border-box;
    cursor: grab;
    touch-action: none;
    user-select: none;
  }

  .view-range-thumb:hover,
  .view-range-thumb.dragging {
    background: color-mix(
      in srgb,
      var(--block-border, var(--flipcel-panel-border, #8a8a8a)) 78%,
      transparent
    );
  }

  .view-range-thumb.dragging,
  .view-range-thumb:active {
    cursor: grabbing;
  }

  /* Tags paint above frame numbers (same strip; z-order, not a second row). */
  .timeline-tags-layer {
    position: absolute;
    inset: 0;
    z-index: 3;
    overflow: hidden;
    border-radius: 6px;
    pointer-events: none;
  }

  .timeline-tags-content {
    position: relative;
    height: 100%;
    width: max-content;
    min-width: 100%;
    will-change: transform;
  }

  .frame-tag {
    position: absolute;
    top: 2px;
    bottom: 2px;
    z-index: 1;
    box-sizing: border-box;
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 2px;
    min-width: 0;
    padding: 0 6px;
    border-radius: 4px;
    background: color-mix(
      in srgb,
      var(--flipcel-accent, #5a74d8) 55%,
      var(--block-face-bg, #383838)
    );
    color: var(--flipcel-accent-contrast, #ffffff);
    cursor: pointer;
    overflow: visible;
    user-select: none;
    pointer-events: auto;
  }

  .frame-tag:hover {
    filter: brightness(1.06);
  }

  .frame-tag.selected {
    outline: 1px solid color-mix(in srgb, #fff 55%, transparent);
    outline-offset: 0;
  }

  .frame-tag.resizing {
    z-index: 5;
    filter: brightness(1.1);
  }

  .frame-tag-edge {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 6px;
    z-index: 2;
    cursor: ew-resize;
    touch-action: none;
  }

  .frame-tag-edge.start {
    left: -2px;
  }

  .frame-tag-edge.end {
    right: -2px;
  }

  .frame-tag-name {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 10px;
    font-weight: 500;
    letter-spacing: var(--flipcel-letter-spacing, -0.011em);
    line-height: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .tag-actions-fixed {
    position: fixed;
    z-index: 2100;
    transform: translate(-50%, -100%);
    pointer-events: auto;
    font-family: var(--flipcel-font, system-ui, sans-serif);
    animation: frame-actions-pop-in 180ms cubic-bezier(0.34, 1.25, 0.64, 1) both;
  }

  .tag-action-name {
    flex: 1 1 auto;
    min-width: 72px;
    max-width: 140px;
    height: 28px;
    margin: 0;
    padding: 0 8px;
    border: none;
    border-radius: 6px;
    box-sizing: border-box;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    line-height: 1;
    color: var(--flipcel-text-primary, #1a1a1a);
    background: color-mix(in srgb, var(--flipcel-text-primary, #1a1a1a) 8%, transparent);
    outline: none;
  }

  .tag-action-name:focus {
    background: color-mix(in srgb, var(--flipcel-accent, #4a6fb5) 16%, transparent);
  }

  .symbol-frame-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
  }

  .tag-action-mode,
  .goto-frame input {
    height: 28px;
    margin: 0;
    padding: 0 6px;
    border: none;
    border-radius: 6px;
    box-sizing: border-box;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    color: var(--flipcel-text-primary, #1a1a1a);
    background: color-mix(in srgb, var(--flipcel-text-primary, #1a1a1a) 8%, transparent);
  }

  .goto-actions-fixed,
  .tween-actions-fixed {
    position: fixed;
    z-index: 2100;
    transform: translate(-50%, -100%);
    pointer-events: auto;
    font-family: var(--flipcel-font, system-ui, sans-serif);
    animation: frame-actions-pop-in 180ms cubic-bezier(0.34, 1.25, 0.64, 1) both;
  }

  .goto-actions-face {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
  }

  .goto-frame {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 600;
  }

  .goto-frame input {
    width: 64px;
  }

  .goto-overlay {
    z-index: 3;
  }

  .goto-marker {
    position: absolute;
    top: 2px;
    left: calc((var(--f) + 0.5) * var(--frame-cell-w, 15px));
    transform: translateX(-50%);
    width: 0;
    height: 0;
    padding: 0;
    border: none;
    border-left: 4px solid transparent;
    border-right: 4px solid transparent;
    border-top: 6px solid var(--flipcel-accent, #6d5efc);
    background: none;
    pointer-events: auto;
    cursor: pointer;
  }

  .goto-marker.on {
    border-top-color: var(--flipcel-text-primary, #1a1a1a);
  }

  .strip-ruler {
    position: absolute;
    inset: 0;
    z-index: 1;
    overflow: hidden;
    pointer-events: none;
  }

  .strip-ruler-content {
    display: flex;
    flex-direction: row;
    align-items: center;
    height: 100%;
    width: max-content;
    min-width: 100%;
    will-change: transform;
  }

  .ruler-cell {
    font-size: 9px;
    line-height: 1;
    text-align: center;
    color: var(--flipcel-text-muted, #666);
    text-shadow: 0 0 3px var(--block-face-bg, rgba(255, 255, 255, 0.7));
    white-space: nowrap;
    overflow: visible;
    user-select: none;
  }

  .ruler-cell.current {
    color: var(--flipcel-playhead, #f2c14e);
    font-weight: 700;
  }

  /* Playhead flag on the ruler strip. */
  .strip-playhead {
    position: absolute;
    top: -3px;
    bottom: -3px;
    left: 0;
    transform: translateX(-50%);
    width: var(--playhead-flag-w, 20px);
    border-radius: 6px;
    background: var(--flipcel-playhead, #f2c14e);
    z-index: 6;
    cursor: grab;
    touch-action: none;
  }

  .strip-playhead::after {
    content: "";
    position: absolute;
    inset: -4px -8px;
  }

  .strip-playhead:active {
    cursor: grabbing;
  }

  /* Audio rows draw no frame cells: a fixed-width, clipped lane so a clip
     that starts before frame 0 or runs past the end is cut off visually. */
  .audio-strip {
    width: calc(var(--n, 1) * var(--frame-cell-w, 15px));
    height: calc(var(--layers-row-size, var(--layers-control-size)) - 2px);
    overflow: hidden;
  }

  .audio-clip {
    position: absolute;
    top: 2px;
    bottom: 2px;
    left: calc(var(--f) * var(--frame-cell-w, 15px) + 2px);
    width: calc(var(--len) * var(--frame-cell-w, 15px) - 4px);
    border-radius: 4px;
    background: color-mix(in srgb, var(--flipcel-accent, #4a6fb5) 35%, var(--flipcel-panel-surface));
    overflow: hidden;
    pointer-events: auto;
    cursor: grab;
    z-index: 3;
  }

  .audio-clip:active {
    cursor: grabbing;
  }

  .audio-clip svg {
    display: block;
    width: 100%;
    height: 100%;
  }

  .audio-clip path {
    stroke: var(--block-border, #555);
    stroke-width: 1;
    fill: none;
  }

  .strip-row.active .audio-clip path {
    stroke: var(--flipcel-accent, #4a6fb5);
  }
`;
