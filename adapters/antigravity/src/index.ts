export {
  AntigravityHarnessAdapter,
  AntigravityL1RuntimeDriver,
  type AntigravityL1Options,
  type CliCommandRunner,
} from "./l1-driver.js";

export {
  AntigravityUiSurfacePlugin,
  findSidecarPreloadJs,
  formatWorkflowWakeupMessage,
  loadAntigravityPluginManifest,
  renderSidecarAuxPaneHtml,
  resolvePluginBundleDir,
  startPlexusSidecarServer,
  type PlexusSidecarServerHandle,
  type PlexusSidecarServerOptions,
  type SidecarDaemonEndpoint,
  type SidecarWakeTarget,
} from "./sidecar-bridge.js";

export {
  installAntigravityPlugin,
  type InstallAntigravityPluginOptions,
  type InstallAntigravityPluginResult,
} from "./install-plugin.js";
