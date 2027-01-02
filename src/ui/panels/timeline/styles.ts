import { css } from "lit";

export const timelinePanelStyles = css`
  :host {
    --frame-cell-w: 20px;
    --layers-row-size: 28px;
    --layers-control-size: 22px;
    --layers-side-width: 214px;
    --tl-ruler-h: 24px;
    --tl-bar-h: 28px;
  }

  @media (max-width: 640px) {
    :host {
      --layers-side-width: clamp(148px, 40vw, 210px);
    }
  }

  @media (pointer: coarse) {
    :host {
      --layers-row-size: 36px;
      --layers-control-size: 26px;
      --tl-bar-h: 32px;
    }
  }

  /* ---- Docked Context-Aware Top Bar ---- */

  .tl-context-bar {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 6px;
    height: var(--tl-bar-h);
    flex: 0 0 auto;
    margin-bottom: 4px;
    min-width: 0;
  }

  .tl-context-left {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 6px;
    width: var(--layers-side-width);
    flex: 0 0 auto;
    min-width: 0;
  }

  .tl-bar-sep {
    width: 1px;
    height: 14px;
    background: color-mix(in srgb, var(--flipcel-text-muted, #888) 32%, transparent);
    flex: 0 0 auto;
  }

  .tl-context-right {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    flex: 1 1 auto;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .tl-context-right::-webkit-scrollbar {
    display: none;
  }

  .tl-strip-group {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex: 0 0 auto;
  }

  .layer-add-split {
    display: inline-flex;
    align-items: stretch;
    border-radius: 5px;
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
    color: var(--flipcel-text-primary, #e2e2e2);
    cursor: pointer;
    height: 100%;
    -webkit-tap-highlight-color: transparent;
    transition: background 80ms ease;
  }

  .layer-add-split .layer-add-main {
    width: 24px;
  }

  .layer-add-split .layer-add-caret {
    width: 14px;
    border-left: 1px solid color-mix(in srgb, var(--flipcel-text-primary, #e2e2e2) 18%, transparent);
  }

  .layer-add-split .layer-add-main:hover,
  .layer-add-split .layer-add-caret:hover,
  .layer-add-split .layer-add-caret.on {
    background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 28%, transparent);
    color: var(--flipcel-text-primary, #ffffff);
  }

  .tl-bar-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    height: var(--layers-control-size);
    padding: 0 7px;
    border: none;
    border-radius: 5px;
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    color: var(--flipcel-text-primary, #e2e2e2);
    font: inherit;
    font-size: 11px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
    transition: background 80ms ease, color 80ms ease;
  }

  .tl-bar-btn.icon-only {
    width: var(--layers-control-size);
    padding: 0;
  }

  .tl-bar-btn svg {
    display: block;
    flex: 0 0 auto;
  }

  .tl-bar-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 22%, var(--block-depth-color, var(--flipcel-panel-depth)));
  }

  .tl-bar-btn.on {
    background: var(--flipcel-accent, #5a74d8);
    color: var(--flipcel-accent-contrast, #ffffff);
  }

  .tl-bar-btn.negative {
    color: var(--flipcel-negative, #d66868);
  }

  .tl-bar-btn.negative:hover:not(:disabled) {
    background: color-mix(in srgb, var(--flipcel-negative, #d66868) 24%, var(--block-depth-color, var(--flipcel-panel-depth)));
  }

  /* Hold stepper (− [Nf] +) inside docked selection bar */
  .hold-stepper {
    display: inline-flex;
    align-items: center;
    border-radius: 5px;
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    overflow: hidden;
    height: var(--layers-control-size);
  }

  .hold-stepper-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 100%;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--flipcel-text-primary, #e6e6e6);
    font: inherit;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
  }

  .hold-stepper-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 28%, transparent);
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
    height: 100%;
    padding: 0 3px;
    font-size: 11px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: var(--flipcel-text-primary, #f0f0f0);
    cursor: ew-resize;
    touch-action: none;
    user-select: none;
  }

  .tag-action-name {
    width: 116px;
    height: var(--layers-control-size);
    margin: 0;
    padding: 0 7px;
    border: 1px solid color-mix(in srgb, var(--block-border, #666) 35%, transparent);
    border-radius: 5px;
    box-sizing: border-box;
    font: inherit;
    font-size: 11px;
    font-weight: 600;
    color: var(--flipcel-text-primary, #f0f0f0);
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    outline: none;
  }

  .tag-action-name:focus {
    border-color: var(--flipcel-accent, #5a74d8);
  }

  /* ---- Ruler Row (Adaptive Frames / Seconds + Tags + Slim Playhead) ---- */

  .timeline-ruler-row {
    position: relative;
    z-index: 2;
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 6px;
    height: var(--tl-ruler-h);
    flex: 0 0 auto;
    margin-bottom: 3px;
    min-width: 0;
  }

  .timeline-ruler-spacer {
    width: var(--layers-side-width);
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    padding: 0 1px;
    box-sizing: border-box;
    font-size: 10px;
    font-weight: 600;
    color: var(--flipcel-text-muted, #9a9a9a);
    user-select: none;
  }

  .tl-meta-group {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    font-variant-numeric: tabular-nums;
  }

  .tl-meta-input {
    width: 32px;
    height: 20px;
    margin: 0;
    padding: 0 3px;
    border: 1px solid transparent;
    border-radius: 4px;
    box-sizing: border-box;
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    color: var(--flipcel-text-primary, #e6e6e6);
    font: inherit;
    font-size: 10.5px;
    font-weight: 600;
    text-align: center;
    font-variant-numeric: tabular-nums;
    outline: none;
    -moz-appearance: textfield;
  }

  .tl-meta-input::-webkit-inner-spin-button,
  .tl-meta-input::-webkit-outer-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }

  .tl-meta-input:hover {
    border-color: color-mix(in srgb, var(--flipcel-text-muted, #888) 40%, transparent);
  }

  .tl-meta-input:focus {
    border-color: var(--flipcel-accent, #5a74d8);
  }

  .tl-meta-input.fps {
    width: 28px;
  }

  .timeline-strip {
    position: relative;
    height: var(--tl-ruler-h);
    flex: 1 1 auto;
    min-width: 0;
    overflow: visible;
    --playhead-flag-w: 16px;
    --playhead-side-overhang: max(
      0px,
      calc((var(--playhead-flag-w) - var(--frame-cell-w, 20px)) / 2)
    );
    clip-path: inset(-3px calc(-1 * var(--playhead-side-overhang)));
    border-radius: 6px;
    background: var(--block-depth-color, var(--flipcel-panel-depth));
    touch-action: none;
    cursor: pointer;
  }

  .strip-ruler {
    position: absolute;
    inset: 0;
    z-index: 1;
    overflow: hidden;
    border-radius: 6px;
    pointer-events: none;
  }

  .strip-ruler-content {
    position: relative;
    height: 100%;
    width: max-content;
    min-width: 100%;
    will-change: transform;
  }

  .ruler-tick {
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc(var(--f) * var(--frame-cell-w));
    width: var(--frame-cell-w);
    display: flex;
    align-items: center;
    justify-content: center;
    border-right: 1px solid color-mix(in srgb, var(--flipcel-text-muted, #999) 24%, transparent);
    box-sizing: border-box;
    font-size: 9px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    color: var(--flipcel-text-muted, #9a9a9a);
    white-space: nowrap;
    user-select: none;
  }

  /* Tags restore full vertical ruler height */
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
    align-items: center;
    padding: 0 6px;
    border-radius: 4px;
    background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 62%, var(--block-face-bg, #333));
    color: var(--flipcel-accent-contrast, #ffffff);
    cursor: pointer;
    user-select: none;
    pointer-events: auto;
  }

  .frame-tag:hover {
    filter: brightness(1.08);
  }

  .frame-tag.selected {
    outline: 1.5px solid var(--flipcel-playhead, #f2c14e);
    cursor: grab;
  }

  .frame-tag.selected:active {
    cursor: grabbing;
  }

  .frame-tag-edge {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 6px;
    cursor: ew-resize;
    touch-action: none;
  }

  .frame-tag-edge.start { left: -2px; }
  .frame-tag-edge.end { right: -2px; }

  .frame-tag-name {
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Original full-size playhead flag on the ruler */
  .strip-playhead {
    position: absolute;
    top: -3px;
    bottom: -3px;
    left: 0;
    transform: translateX(-50%);
    width: var(--playhead-flag-w, 16px);
    border-radius: 6px;
    background: var(--flipcel-playhead, #f2c14e);
    z-index: 6;
    cursor: grab;
    touch-action: none;
    pointer-events: auto;
  }

  .strip-playhead::after {
    content: "";
    position: absolute;
    inset: -4px -8px;
  }

  .strip-playhead:active {
    cursor: grabbing;
  }

  /* ---- Main Scroll Area (Layers Column + Cel Tracks) ---- */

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
    gap: 6px;
    min-width: 0;
  }

  .side-column {
    display: flex;
    flex-direction: column;
    width: var(--layers-side-width);
    flex: 0 0 auto;
    min-width: 0;
  }

  .frames-group {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .frames-viewport {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
  }

  .frames-viewport::-webkit-scrollbar {
    display: none;
  }

  .frames-content {
    position: relative;
    width: max-content;
    min-width: 100%;
  }

  .strip-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .strip-row {
    height: var(--layers-row-size);
    display: flex;
    align-items: stretch;
    border-radius: 6px;
    background: color-mix(in srgb, var(--block-face-bg, #2a2a2a) 45%, transparent);
    transition: background 90ms ease;
  }

  .strip-row.active {
    background: color-mix(in srgb, var(--block-face-bg, #2a2a2a) 68%, transparent);
  }

  .strip-row.hidden {
    opacity: 0.45;
  }

  .strip-row.locked {
    opacity: 0.72;
  }

  /* ---- O(keyframes) Solid Cel Track ---- */

  .cel-track {
    position: relative;
    width: calc(var(--n, 1) * var(--frame-cell-w));
    flex: 0 0 auto;
    height: 100%;
    border-radius: 6px;
    background-color: color-mix(in srgb, var(--block-depth-color, var(--flipcel-panel-depth)) 82%, transparent);
    box-shadow: inset -2px 0 0 color-mix(in srgb, var(--flipcel-playhead, #f2c14e) 48%, transparent);
    overflow: hidden;
    cursor: pointer;
    user-select: none;
    touch-action: none;
  }

  .strip-row.active .cel-track {
    background-color: var(--block-depth-color, var(--flipcel-panel-depth));
  }

  /* Clear vertical end-of-animation boundary marker across all tracks */
  .timeline-end-marker {
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc(var(--n, 1) * var(--frame-cell-w));
    width: 2px;
    background: color-mix(in srgb, var(--flipcel-text-muted, #aaa) 45%, transparent);
    pointer-events: none;
    z-index: 4;
  }

  /* High-contrast CSS frame gridlines + subtle 4-frame beat banding */
  .cel-track.tier-micro {
    background-image:
      repeating-linear-gradient(
        to right,
        transparent 0,
        transparent calc(var(--frame-cell-w) - 1px),
        color-mix(in srgb, var(--flipcel-text-primary, #ffffff) 22%, transparent) calc(var(--frame-cell-w) - 1px),
        color-mix(in srgb, var(--flipcel-text-primary, #ffffff) 22%, transparent) var(--frame-cell-w)
      ),
      repeating-linear-gradient(
        to right,
        color-mix(in srgb, #ffffff 7%, transparent) 0,
        color-mix(in srgb, #ffffff 7%, transparent) calc(4 * var(--frame-cell-w)),
        transparent calc(4 * var(--frame-cell-w)),
        transparent calc(8 * var(--frame-cell-w))
      );
  }

  .cel-track.tier-medium {
    background-image:
      repeating-linear-gradient(
        to right,
        transparent 0,
        transparent calc(var(--frame-cell-w) - 1px),
        color-mix(in srgb, var(--flipcel-text-primary, #ffffff) 14%, transparent) calc(var(--frame-cell-w) - 1px),
        color-mix(in srgb, var(--flipcel-text-primary, #ffffff) 14%, transparent) var(--frame-cell-w)
      ),
      repeating-linear-gradient(
        to right,
        color-mix(in srgb, #ffffff 7%, transparent) 0,
        color-mix(in srgb, #ffffff 7%, transparent) calc(4 * var(--frame-cell-w)),
        transparent calc(4 * var(--frame-cell-w)),
        transparent calc(8 * var(--frame-cell-w))
      );
  }

  /* Solid Rounded Cel Block (Logic Pro Piano Roll tactile bar style) */
  .cel-block {
    position: absolute;
    top: 3px;
    bottom: 3px;
    left: calc(var(--f) * var(--frame-cell-w) + 1px);
    width: max(2px, calc(var(--len) * var(--frame-cell-w) - 2px));
    border-radius: 5px;
    box-sizing: border-box;
    pointer-events: none;
    display: flex;
    align-items: center;
    gap: 4px;
    overflow: visible;
    transition: opacity 80ms ease, filter 80ms ease;
  }

  .cel-track.tier-macro .cel-block {
    top: 4px;
    bottom: 4px;
    left: calc(var(--f) * var(--frame-cell-w));
    width: max(1.5px, calc(var(--len) * var(--frame-cell-w) - 0.5px));
    border-radius: 2px;
  }

  .cel-block--filled {
    background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 46%, var(--block-face-bg, #323232));
    border: 1px solid color-mix(in srgb, var(--flipcel-accent, #5a74d8) 65%, transparent);
  }

  .strip-row.active .cel-block--filled {
    background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 62%, var(--block-face-bg, #323232));
    border-color: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 82%, transparent);
  }

  .cel-block--blank {
    background: color-mix(in srgb, var(--flipcel-text-muted, #9a9a9a) 18%, var(--block-face-bg, #2c2c2c));
    border: 1px dashed color-mix(in srgb, var(--flipcel-text-primary, #e0e0e0) 52%, transparent);
  }

  .strip-row.active .cel-block--blank {
    background: color-mix(in srgb, var(--flipcel-text-muted, #b0b0b0) 24%, var(--block-face-bg, #2e2e2e));
    border-color: color-mix(in srgb, var(--flipcel-text-primary, #f0f0f0) 68%, transparent);
  }

  .cel-block--tween {
    background: color-mix(in srgb, var(--flipcel-symbol-accent, #7a6cff) 52%, var(--block-face-bg, #323232));
    border: 1px solid color-mix(in srgb, var(--flipcel-symbol-accent, #7a6cff) 78%, transparent);
  }

  .cel-block--tween-broken {
    border-style: dashed;
    border-color: var(--flipcel-negative, #d66868);
  }

  .cel-block.selected,
  .strip-row.active .cel-block.selected {
    border-color: var(--flipcel-playhead, #f2c14e);
    outline: 2px solid var(--flipcel-playhead, #f2c14e);
    outline-offset: -1px;
    z-index: 3;
  }

  .cel-block.leaving {
    opacity: 0.28;
  }

  .cel-block.resizing {
    filter: brightness(1.14);
    z-index: 3;
  }

  /* Keyframe dot centered precisely inside the cel's first frame column */
  .cel-dot {
    position: absolute;
    top: 50%;
    left: calc(var(--frame-cell-w) / 2 - 1px);
    transform: translate(-50%, -50%);
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex: 0 0 auto;
    background: var(--flipcel-accent-contrast, #ffffff);
    opacity: 0.9;
    pointer-events: none;
  }

  .cel-dot.blank {
    background: transparent;
    border: 1.5px solid var(--flipcel-text-primary, #e4e4e4);
    opacity: 0.85;
    box-sizing: border-box;
  }

  .cel-tween-line {
    flex: 1 1 auto;
    height: 1.5px;
    margin: 0 6px 0 2px;
    background: linear-gradient(90deg, rgba(255, 255, 255, 0.72), rgba(255, 255, 255, 0.18));
    border-radius: 1px;
  }

  /* Sleek touch-first trailing-edge trim grip (3px visual pill, expanded touch hit area) */
  .cel-trim-handle {
    position: absolute;
    top: 2px;
    bottom: 2px;
    right: 2px;
    width: 5px;
    padding: 0;
    border: none;
    border-radius: 2px;
    background: transparent;
    cursor: ew-resize;
    pointer-events: auto;
    touch-action: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    z-index: 4;
  }

  .cel-trim-handle::before {
    content: "";
    width: 2.5px;
    height: 12px;
    border-radius: 999px;
    background: var(--flipcel-playhead, #f2c14e);
    box-shadow: 0 0 3px rgba(0, 0, 0, 0.55);
    transition: transform 90ms ease, background 90ms ease;
  }

  .cel-trim-handle:hover::before,
  .cel-trim-handle.active::before {
    transform: scaleX(1.3);
    background: #ffffff;
  }

  /* Expanded invisible touch hit area without covering adjacent cels visually */
  @media (pointer: coarse) {
    .cel-trim-handle::after {
      content: "";
      position: absolute;
      top: -6px;
      bottom: -6px;
      left: -10px;
      right: -8px;
    }
  }

  /* Desktop-only hover-edge trim zone on unselected cels (bonus for mouse/pen) */
  .cel-hover-trim {
    display: none;
  }

  @media (hover: hover) and (pointer: fine) {
    .cel-hover-trim {
      display: block;
      position: absolute;
      top: 0;
      bottom: 0;
      right: 0;
      width: 6px;
      padding: 0;
      border: none;
      background: transparent;
      cursor: ew-resize;
      pointer-events: auto;
      z-index: 3;
    }

    .cel-hover-trim:hover::after {
      content: "";
      position: absolute;
      top: 3px;
      bottom: 3px;
      right: 1px;
      width: 2px;
      border-radius: 1px;
      background: var(--flipcel-playhead, #f2c14e);
    }
  }

  /* Explicit blue EMF range band (only visible when Edit Multiple Frames is active) */
  .emf-range-band {
    position: absolute;
    top: 1px;
    bottom: 1px;
    left: calc(var(--f) * var(--frame-cell-w));
    width: max(3px, calc(var(--len) * var(--frame-cell-w)));
    border-radius: 5px;
    background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 28%, transparent);
    box-shadow: inset 0 0 0 1.5px var(--flipcel-accent, #6d89ff);
    pointer-events: none;
    z-index: 2;
  }

  /* Transient marquee box (visible ONLY while dragging on empty track space) */
  .tl-marquee-box {
    position: absolute;
    pointer-events: none;
    border-radius: 5px;
    background: color-mix(in srgb, var(--flipcel-playhead, #f2c14e) 16%, transparent);
    border: 1.5px dashed var(--flipcel-playhead, #f2c14e);
    box-sizing: border-box;
    z-index: 6;
  }

  .cel-ghost-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 4;
  }

  .cel-ghost {
    opacity: 0.65;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
  }

  /* Playhead vertical needle across tracks */
  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc((var(--playhead-f, 0) + 0.5) * var(--frame-cell-w));
    width: 0;
    z-index: 5;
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
    opacity: 0.9;
  }

  /* Symbol goto markers */
  .goto-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 4;
  }

  .goto-marker {
    position: absolute;
    top: 1px;
    left: calc((var(--f) + 0.5) * var(--frame-cell-w));
    transform: translateX(-50%);
    width: 0;
    height: 0;
    padding: 0;
    border: none;
    border-left: 4px solid transparent;
    border-right: 4px solid transparent;
    border-top: 6px solid var(--flipcel-symbol-accent, #7a6cff);
    background: none;
    pointer-events: auto;
    cursor: pointer;
  }

  .goto-marker.on {
    border-top-color: #ffffff;
  }

  /* Audio Track */
  .audio-clip {
    position: absolute;
    top: 3px;
    bottom: 3px;
    left: calc(var(--f) * var(--frame-cell-w) + 1px);
    width: max(4px, calc(var(--len) * var(--frame-cell-w) - 2px));
    border-radius: 5px;
    background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 32%, var(--block-face-bg, #363636));
    border: 1px solid color-mix(in srgb, var(--flipcel-accent, #5a74d8) 55%, transparent);
    overflow: hidden;
    pointer-events: auto;
    cursor: grab;
    z-index: 3;
  }

  .audio-clip:active { cursor: grabbing; }

  .audio-clip svg {
    display: block;
    width: 100%;
    height: 100%;
  }

  .audio-clip path {
    stroke: var(--flipcel-text-primary, #e2e2e2);
    stroke-width: 1;
    fill: none;
    opacity: 0.72;
  }

  /* Custom slim horizontal pan scrollbar in panel footer */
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

  /* ---- Shared Compact Dropdown Popover Menus ---- */

  .tl-popover-menu {
    position: fixed;
    z-index: 2200;
    pointer-events: auto;
    font-family: var(--flipcel-font, system-ui, sans-serif);
    font-size: 12px;
    font-weight: 500;
    min-width: 158px;
    max-width: 240px;
    animation: tl-menu-in 140ms cubic-bezier(0.34, 1.25, 0.64, 1) both;
  }

  @keyframes tl-menu-in {
    0% { transform: scale(0.92); opacity: 0; }
    100% { transform: scale(1); opacity: 1; }
  }

  .tl-menu-shell {
    background: var(--flipcel-panel-depth, #222);
    border: var(--flipcel-block-border-width, 1px) solid var(--flipcel-panel-border, #444);
    border-radius: var(--flipcel-block-radius, 8px);
    box-shadow: var(--flipcel-shadow-panel, 0 6px 20px rgba(0, 0, 0, 0.35));
    overflow: hidden;
  }

  .tl-menu-face {
    background: var(--flipcel-panel-surface, #2b2b2b);
    padding: 4px;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .tl-menu-face.row {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    padding: 6px;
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
    color: var(--flipcel-text-primary, #f0f0f0);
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
    gap: 7px;
    min-width: 0;
  }

  .tl-menu-item-left svg {
    display: block;
    flex: 0 0 auto;
    opacity: 0.8;
  }

  .tl-menu-item:hover:not(:disabled) {
    background: var(--flipcel-accent-muted, rgba(77, 115, 215, 0.28));
  }

  .tl-menu-item:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .tl-menu-item.active {
    background: var(--flipcel-accent-muted, rgba(77, 115, 215, 0.28));
    color: var(--flipcel-accent, #6d89ff);
  }

  .tl-menu-item.negative {
    color: var(--flipcel-negative, #d66868);
  }

  .tl-menu-item.negative:hover:not(:disabled) {
    background: color-mix(in srgb, var(--flipcel-negative, #d66868) 25%, transparent);
  }

  .tl-menu-check {
    display: inline-flex;
    align-items: center;
    color: var(--flipcel-accent, #6d89ff);
    font-size: 11px;
    font-weight: 700;
  }

  .tl-menu-divider {
    height: 1px;
    margin: 3px 6px;
    background: color-mix(in srgb, var(--flipcel-text-primary, #888) 14%, transparent);
  }

  .goto-frame {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 600;
    color: var(--flipcel-text-primary, #f0f0f0);
  }

  .goto-frame input {
    width: 56px;
    height: 24px;
    padding: 0 6px;
    border: none;
    border-radius: 5px;
    font: inherit;
    color: var(--flipcel-text-primary, #f0f0f0);
    background: var(--block-depth-color, var(--flipcel-panel-depth));
  }
`;
