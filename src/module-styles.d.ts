/**
 * What `@ekklesia/module-ui-build` turns a local stylesheet import into: that stylesheet's compiled
 * CSS **text**, as a string (ADR 0040).
 *
 * ```ts
 * import styles from "./styles.css";
 * export default defineModuleUi({ id, version, styles, mount });
 * ```
 *
 * There is no sidecar file and no URL — the text is compiled into the declared JavaScript artifact,
 * and the host installs it into the artifact's isolated root at mount. Copy this file into your own
 * module and include it in your UI TypeScript project.
 */
declare module "*.css" {
  const stylesheet: string;
  export default stylesheet;
}
