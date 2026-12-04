import type { ModuleConfiguration } from "@ekklesia/module-sdk";
import {
  isSignageBackgroundMode,
  SIGNAGE_DEFAULT_SETTINGS,
  SIGNAGE_HEX_COLOR,
  type SignageSettings,
} from "../shared/settings.js";

/**
 * Reads Signage's own declared configuration through the one platform contract that offers it.
 *
 * Signage never reads `process.env`, never queries a platform table for a setting, and has no way to
 * see another module's configuration — which is what keeps it runnable under a future standalone
 * host that stores configuration somewhere else entirely.
 *
 * The manifest declares a default for every key, so in a real deployment each accessor is guaranteed
 * a value before any Signage code runs. The fallbacks exist because the accessors are typed
 * `T | undefined` for keys a manifest does not declare, and because a module-layer test may
 * construct a `ModuleConfiguration` by hand.
 */
export function readSignageSettings(config: ModuleConfiguration): SignageSettings {
  const defaults = SIGNAGE_DEFAULT_SETTINGS;
  const backgroundColor = config.getString("defaultBackgroundColor");
  const backgroundMode = config.getEnum("defaultBackgroundMode");
  const durationSeconds = config.getInteger("nativeImageDurationSeconds");
  const heartbeatSeconds = config.getInteger("viewerHeartbeatWriteSeconds");
  return Object.freeze({
    crossfadeMs: config.getInteger("crossfadeMilliseconds") ?? defaults.crossfadeMs,
    nativeImageDurationMs:
      durationSeconds === undefined ? defaults.nativeImageDurationMs : durationSeconds * 1000,
    nativePresentation: Object.freeze({
      backgroundColor:
        backgroundColor !== undefined && SIGNAGE_HEX_COLOR.test(backgroundColor)
          ? backgroundColor.toLowerCase()
          : defaults.nativePresentation.backgroundColor,
      backgroundDarkened:
        config.getBoolean("defaultBackgroundDarkened") ??
        defaults.nativePresentation.backgroundDarkened,
      backgroundMode: isSignageBackgroundMode(backgroundMode)
        ? backgroundMode
        : defaults.nativePresentation.backgroundMode,
      blurPixels: config.getInteger("defaultBlurPixels") ?? defaults.nativePresentation.blurPixels,
    }),
    playbackHistoryLimit:
      config.getInteger("playbackHistoryLimit") ?? defaults.playbackHistoryLimit,
    providerTimeoutMs:
      config.getInteger("providerTimeoutMilliseconds") ?? defaults.providerTimeoutMs,
    timezone: config.getString("timezone") ?? defaults.timezone,
    viewerHeartbeatWriteMs:
      heartbeatSeconds === undefined ? defaults.viewerHeartbeatWriteMs : heartbeatSeconds * 1000,
  });
}
