import { css } from "lit";

/** Shaded inset card shared by panel sections and toolbar groups. */
export const insetSurfaceCss = css`
  box-sizing: border-box;
  border-radius: var(--flipcel-content-radius, 6px);
  padding: var(--flipcel-space-2, 8px);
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
    grid-template-columns: repeat(auto-fit, minmax(min(var(--btn-min-width, 76px), 100%), 1fr));
    gap: var(--btn-gap, var(--flipcel-space-2, 8px));
    align-items: stretch;
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }

  .btn-group > *,
  .row > *,
  .grid > * {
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
    grid-template-columns: repeat(auto-fill, minmax(min(var(--btn-icon-size, 38px), 100%), 1fr));
    gap: var(--btn-gap, 6px);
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
    gap: var(--btn-gap, 6px);
    min-width: 0;
    box-sizing: border-box;
  }
`;
