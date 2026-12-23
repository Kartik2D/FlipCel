import { css } from "lit";

/** Shaded inset card shared by panel sections and toolbar groups. */
export const insetSurfaceCss = css`
  box-sizing: border-box;
  border-radius: var(--flipcel-content-radius, 5px);
  padding: var(--flipcel-space-2, 5px);
  background: var(
    --flipcel-panel-inset-bg,
    color-mix(
      in srgb,
      var(--flipcel-panel-depth, #d4d4d4) 45%,
      var(--block-face-bg, var(--flipcel-panel-surface, #ffffff))
    )
  );
  color: var(--flipcel-text-secondary, #333333);
`;

/** Responsive group and button-row layout used by every panel. */
export const sharedLayoutStyles = css`
  .panel-group {
    ${insetSurfaceCss}
    width: 100%;
    min-width: 0;
  }

  .btn-group,
  .row,
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(var(--btn-min-width, 58px), 100%), 1fr));
    gap: var(--btn-gap, var(--flipcel-space-1, 4px));
    align-items: stretch;
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }

  /* Compact single-row segmented options (e.g. Add | Subtract | Inside). */
  .segmented {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
    gap: 2px;
    padding: 2px;
    border-radius: var(--flipcel-content-radius, 5px);
    background: var(--block-depth-color, var(--flipcel-panel-depth, #070707));
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }

  .segmented > blocky-button {
    display: block;
    width: 100%;
    max-width: 100%;
    --block-radius: max(3px, calc(var(--flipcel-content-radius, 5px) - 1px));
    --flipcel-flat-button-padding: 3px 5px;
  }

  .segmented > blocky-button:not([active]):not([positive]):not([negative]):not([neutral]):not([accent]) {
    --block-face-bg: transparent;
  }

  .btn-group > *,
  .row > *,
  .grid > *,
  .segmented > * {
    min-width: 0;
  }

  .btn-group > blocky-button,
  .row > blocky-button,
  .grid > blocky-button {
    display: block;
    width: 100%;
    max-width: 100%;
  }

  .btn-group-icons {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(var(--btn-icon-size, 30px), 100%), 1fr));
    gap: var(--btn-gap, 4px);
    align-items: center;
    justify-items: center;
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }

  .btn-group-wrap {
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--btn-gap, 4px);
    min-width: 0;
    box-sizing: border-box;
  }
`;
