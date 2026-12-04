import { defineModuleUi } from "@ekklesia/module-ui-sdk";
import { EKKLESIA_UI_STYLESHEET } from "@ekklesia/ui";
import { createRoot } from "react-dom/client";
import { SIGNAGE_VERSION } from "../shared/version.js";
import { SignageDashboard } from "./SignageDashboard.js";
import ownStyles from "./styles.css";

/**
 * Signage's compiled management-UI artifact. `pnpm build` bundles this file and everything it
 * imports into the single browser artifact `entrypoints.ui` declares.
 *
 * `styles` is this artifact's complete stylesheet — the shared elements' rules plus Signage's own —
 * compiled in as text and installed by the host into this artifact's isolated root at mount
 * (ADR 0040). The design tokens both stylesheets reference are inherited from the host's own root
 * rather than bundled (ADR 0039).
 */
export default defineModuleUi({
  id: "signage",
  version: SIGNAGE_VERSION,
  styles: `${EKKLESIA_UI_STYLESHEET}\n${ownStyles}`,
  mount(container, context) {
    const root = createRoot(container);
    root.render(<SignageDashboard context={context} />);
    return () => root.unmount();
  },
});
