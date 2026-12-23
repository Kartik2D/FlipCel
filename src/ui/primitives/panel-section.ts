import { LitElement, html, css, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { insetSurfaceCss } from "./layout-styles";

// ============================================================
// Panel Section (shaded inset group inside panel windows)
// ============================================================

@customElement("flipcel-panel-section")
export class FlipCelPanelSection extends LitElement {
  @property({ type: String }) title = "";
  /** Center the section title (e.g. startup theme picker). */
  @property({ type: Boolean, reflect: true, attribute: "center-title" }) centerTitle = false;
  /** Fill remaining vertical space inside a flex `.panel-form` stack. */
  @property({ type: Boolean, reflect: true }) grow = false;

  static styles = css`
    :host {
      display: block;
      width: 100%;
      min-width: 0;
      ${insetSurfaceCss}
    }

    :host([grow]) {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }

    .section-title {
      margin: 0 0 var(--flipcel-space-1, 4px);
      font: inherit;
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      color: var(--flipcel-text-muted, #888888);
      text-transform: none;
    }

    :host([center-title]) .section-title {
      text-align: center;
    }

    .section-body {
      display: flex;
      flex-direction: column;
      gap: var(--flipcel-space-2, 5px);
      min-width: 0;
    }

    :host([grow]) .section-body {
      flex: 1 1 auto;
      min-height: 0;
    }
  `;

  render() {
    return html`
      ${this.title
        ? html`<h3 class="section-title">${this.title}</h3>`
        : nothing}
      <div class="section-body">
        <slot></slot>
      </div>
    `;
  }
}
