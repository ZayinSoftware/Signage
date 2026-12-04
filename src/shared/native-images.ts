/**
 * Everything about a native Signage image that both halves of the module must agree on.
 *
 * Import-free on purpose: this file is compiled into the Node server project *and* into the browser
 * artifacts, so the server's stored presentation and the display's painted presentation are resolved
 * by the same function rather than by two implementations that drift.
 */

/** The identity Signage's own built-in content provider registers under. It is an ordinary provider
 * from every other part of the system's point of view (ADR 0001), which is why there is exactly one
 * selection pipeline instead of a native special case. */
export const SIGNAGE_NATIVE_PROVIDER_ID = "signage.native-images";

/** The renderer identity a native image resolves to. Native images are drawn by Signage's own
 * display code rather than by a contributed renderer, so this is deliberately not a contribution
 * id — a display that sees it renders an image element instead of asking the host to mount
 * anything. */
export const SIGNAGE_NATIVE_RENDERER = "signage.native-image";

export const SIGNAGE_ASPECT_16_9 = 16 / 9;

/**
 * How far from exactly 16:9 an image may be and still be treated as filling the frame.
 *
 * 0.02 accepts the ratios real export pipelines actually produce — 1920×1080 exactly, 1918×1080 from
 * a cropped canvas, 1280×720 — and rejects anything a viewer would see letterboxed. It is a
 * documented tolerance rather than an exact comparison because an exact one would put a 1919-pixel
 * export on a blurred background for no reason a person could see.
 */
export const SIGNAGE_ASPECT_TOLERANCE = 0.02;

export function isSixteenByNine(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false;
  }
  return Math.abs(width / height - SIGNAGE_ASPECT_16_9) <= SIGNAGE_ASPECT_TOLERANCE;
}

export type SignageImageFit = "fill" | "contain";

/** What a scene layer needs to paint one native image. Every value is already resolved: the layer
 * makes no decisions of its own. */
export interface SignageNativeScene {
  readonly fit: SignageImageFit;
  readonly backgroundMode: "blurred" | "solid" | "black" | "none";
  readonly backgroundColor: string;
  readonly backgroundImage: boolean;
  readonly blurPixels: number;
  readonly darkenOpacity: number;
  readonly shadow: boolean;
}

/** The presentation values a slot may override, already merged with the installation defaults by
 * the server. */
export interface SignageNativePresentation {
  readonly backgroundMode: "blurred" | "solid" | "black";
  readonly backgroundColor: string;
  readonly backgroundDarkened: boolean;
  readonly blurPixels: number;
  readonly foregroundShadow: boolean;
}

/** How much a darkened background is dimmed. One value rather than a setting: an operator asking for
 * "darker" wants the text readable, not a dimmer they have to tune. */
export const SIGNAGE_DARKEN_OPACITY = 0.25;

/**
 * Resolves one native image plus its slot's presentation into everything a scene layer needs.
 *
 * A true 16:9 image covers the whole frame on its own — no blurred duplicate, no pillarbox, and no
 * floating-card shadow, all of which would be artefacts on an image that already fits. Anything else
 * is shown **whole** and backed, because cropping a church's slide to fill a screen cuts words off it.
 */
export function resolveNativeScene(
  image: { readonly width: number; readonly height: number },
  presentation: SignageNativePresentation,
): SignageNativeScene {
  if (isSixteenByNine(image.width, image.height)) {
    return {
      backgroundColor: "#000000",
      backgroundImage: false,
      backgroundMode: "none",
      blurPixels: 0,
      darkenOpacity: 0,
      fit: "fill",
      shadow: false,
    };
  }
  return {
    backgroundColor: presentation.backgroundColor,
    backgroundImage: presentation.backgroundMode === "blurred",
    backgroundMode: presentation.backgroundMode,
    blurPixels: presentation.backgroundMode === "blurred" ? presentation.blurPixels : 0,
    darkenOpacity: presentation.backgroundDarkened ? SIGNAGE_DARKEN_OPACITY : 0,
    fit: "contain",
    shadow: true,
  };
}
