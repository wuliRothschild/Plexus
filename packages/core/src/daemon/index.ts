export { computeDaemonBuildHash } from "./build-fingerprint.js";
export {
  DaemonDiagnosticLogger,
  type DaemonDiagnosticLoggerOptions,
  type DiagnosticLevel,
} from "./diagnostic-log.js";
export {
  HostBridgeRegistry,
  type ActiveHostBridgeRecord,
  type HostBridgeRegistryOptions,
} from "./host-bridge-registry.js";
export {
  DaemonAlreadyRunningError,
  acquireDaemonLock,
  acquireExclusiveDaemonLock,
  ensureDaemonToken,
  isProcessAlive,
  readDaemonConnection,
  readDaemonLock,
  type DaemonLockInfo,
  type ExclusiveDaemonLockHandle,
} from "./lock.js";
export {
  buildNativeSessionOpenPlan,
  executeNativeSessionOpenPlan,
  extractUriScheme,
  isUriSchemeRegistered,
  isValidNativeDeepLink,
  resolveExecutableOnPath,
  type NativeSessionOpenMethod,
  type NativeSessionOpenPlan,
  type NativeSpawnFn,
  type OpenNativeSessionResult,
} from "./native-session-opener.js";
export {
  backfillLegacyInteractionOwnership,
  resolveEffectiveOwnerHost,
  resolveEffectiveOwnerTarget,
  type ResolveOwnerHostInput,
} from "./owner-target.js";
export {
  DEFAULT_DAEMON_PORT,
  PlexusDaemon,
  type AntigravityRuntimeContext,
  type DaemonRouteContext,
  type DaemonRouteHandler,
  type HostContextEntry,
  type PlexusDaemonOptions,
} from "./server.js";
export {
  SessionRuntimeCoordinator,
  type RuntimeLifecycleHooks,
  type SessionAcquisitionScope,
  type SessionRuntimeCoordinatorDeps,
} from "./session-runtime-coordinator.js";
export { registerSessionRoutes } from "./session-routes.js";
export { SessionRegistryStore } from "./session-store.js";
export {
  SessionTranscriptStore,
  type SessionTranscriptAppendInput,
} from "./session-transcript-store.js";
