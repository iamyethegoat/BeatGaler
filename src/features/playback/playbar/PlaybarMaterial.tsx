import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import { MultiPassRenderer } from "./engine/GLUtils";
import { afterFirstSound } from "../firstSound";
import vertex from "./engine/vertex.glsl?raw";
import bg from "./engine/fragment-bg.glsl?raw";
import main from "./engine/fragment-main.glsl?raw";
import sdf from "./engine/lib/sdf.glsl?raw";
import math from "./engine/lib/math.glsl?raw";
import color from "./engine/lib/color.glsl?raw";
import grayPresetText from "./playbar-glass-gray.json?raw";
import { pairedGaussianShader, downsampleShader, scaledGaussianWeights } from "./playbar-paired-blur";
import { buildStudioAA } from "./playbar-antialias";
import "./playbar-material.css";

// The playbar's glass (approved in Studio's Gallery 2): one continuous WebGL capsule that refracts the covers scrolling
// behind it. Controls are regular DOM above the material. It is the only WebGL glass of the app: while it is not
// "ready" (no WebGL2, context lost, reduced transparency) the host keeps the system's CSS glass (player.css).

/** What the glass sees behind it: the cover of every card of the gallery (an <img>, or the canvas of a beat without cover). */
const COVERS = ".bg-card-cover img, .bg-card-cover canvas";
/** The gallery's scroller: covers come and go inside it (virtualized rows). */
const SCROLLER = "[data-library-scroll]";

// One material for the capsule and its volume popover (owner, 2026-12-14: same glass in light and dark).
const grayPreset = JSON.parse(grayPresetText);
const mainSdf = /float mainSDF\(vec2 p1, vec2 p2, vec2 p\) \{[\s\S]*?\n\}/;
const capsuleSdf = sdf.replace(mainSdf, `
uniform vec4 u_playbarLens;
float mainSDF(vec2 p1, vec2 p2, vec2 p) {
  vec4 item=u_playbarLens;
  float r=min(item.z,item.w)*0.5;
  return roundedRectSDF((p-item.xy)/u_resolution.y,vec2(0.0),
    item.z/u_resolution.y,item.w/u_resolution.y,r/u_resolution.y,2.0);
}`);
const include = (s: string) => s.replace(/^#include ['"]\.\/lib\/(sdf|math|color)\.glsl['"]\s*$/gm,
  (_, name: string) => name === "sdf" ? capsuleSdf : name === "math" ? math : color);
const originalMain = include(main);
const output = /\bfragColor\s*=\s*outColor\s*;\s*\}\s*$/;

// The vendored shader can draw ten debugging steps, picked by its STEP uniform; the glass always draws the preset's. As a constant
// the driver drops the nine others instead of compiling them five times over (the antialiasing evaluates the shader per sample):
// on a modest GPU that was ~20 s of compiling for the first Play of a browser.
const fixedStep = (shader: string, step: number) => shader.replace(/^uniform int STEP;$/m, `const int STEP = ${step};`);

// Outside the lens render a transparent shadow rather than overwrite live DOM.
// The actual refraction/glare/tint and interior shadow remain the vendored shader.
function buildMaterial() {
  const { controls: preset, timestamp } = grayPreset;
  const shadowed = originalMain.replace(output, `
  float a=1.0-smoothstep(-0.001,0.001,merged);
  float shadowDistance=mainSDF(p1,p2,gl_FragCoord.xy+vec2(${-preset.shadowPosition.x},${-preset.shadowPosition.y})*u_dpr);
  float shadow=exp(-abs(shadowDistance)*u_resolution.y/${Math.max(.001, preset.shadowExpand)})*${.6 * preset.shadowFactor / 100};
  fragColor=vec4(outColor.rgb,a);
  if (merged>0.001) fragColor=vec4(0.0,0.0,0.0,shadow);
}`);
  // null: the vendored shader no longer has the shape this patch expects (the host keeps its CSS glass).
  const transparentMain = shadowed === originalMain ? null : fixedStep(shadowed, preset.step);
  const antialiased = buildStudioAA(originalMain, "shadow", {
    x: preset.shadowPosition.x, y: preset.shadowPosition.y, expand: preset.shadowExpand, factor: preset.shadowFactor,
  });
  const capsuleAA = antialiased && fixedStep(antialiased, preset.step);
  // The blur runs at half resolution with paired taps, so its weights are scaled to that resolution.
  const blurWeights = scaledGaussianWeights(preset.blurRadius, .5);
  return { preset, timestamp, transparentMain, capsuleAA, blurWeights };
}
// Built on first use: no shader text is assembled until a playbar exists.
let built: ReturnType<typeof buildMaterial> | undefined;
const material = () => built ??= buildMaterial();

// The host may give its own tint as "r, g, b, a" (0-255, 0-1) in --studio-glass-tint.
function hostTint(host: HTMLElement): number[] | null {
  const parts = getComputedStyle(host).getPropertyValue("--studio-glass-tint").split(",").map(Number);
  return parts.length === 4 && parts.every(Number.isFinite) ? [parts[0] / 255, parts[1] / 255, parts[2] / 255, parts[3]] : null;
}

/** The scene behind the glass: the page's colour (--studio-glass-scene) and the covers that are under it right now. */
function paintScene(ctx: CanvasRenderingContext2D, host: HTMLElement, left: number, top: number, w: number, h: number) {
  ctx.fillStyle = getComputedStyle(host).getPropertyValue("--studio-glass-scene").trim() || "#0c0c0c";
  ctx.fillRect(0, 0, w, h);
  document.querySelectorAll<HTMLImageElement | HTMLCanvasElement>(COVERS).forEach(cover => {
    if (cover instanceof HTMLImageElement ? !cover.complete || !cover.naturalWidth : !cover.width || !cover.height) return;
    const r = cover.getBoundingClientRect();
    if (r.right < left || r.left > left + w || r.bottom < top || r.top > top + h) return;
    try { ctx.drawImage(cover, r.left - left, r.top - top, r.width, r.height); } catch { /* cover still decoding */ }
  });
}

/** If no sound comes (a beat left paused, a play that failed), the glass is built anyway after this long. */
const FIRST_SOUND_WAIT_MS = 4000;
/** How often the driver is asked whether the shaders are compiled. */
const COMPILE_CHECK_MS = 32;

const reducedTransparency = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-transparency: reduce)").matches;

/**
 * Draws the glass of `hostRef` (the playbar capsule, or its volume popover) on a canvas behind the host's content and
 * marks the host `data-studio-material="ready"`. It only draws on demand (scroll, resize, covers changing), never while
 * the tab is hidden, and gives its WebGL context back when the host unmounts.
 * The sound comes first: the WebGL context and its shaders (seconds to compile on a modest GPU) are only created after the first
 * sound of the page, and compiled without holding the page. Until the glass is ready the host keeps its CSS glass.
 */
export default function PlaybarMaterial({ hostRef }: { hostRef: RefObject<HTMLDivElement | null> }) {
  const display = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const host = hostRef.current, canvas = display.current;
    if (!host || !canvas) return;
    // No WebGL2 (or a user who asked for less transparency): the host keeps its CSS glass and nothing is created.
    if (typeof WebGL2RenderingContext === "undefined" || typeof ResizeObserver === "undefined" || reducedTransparency()) {
      host.dataset.studioMaterial = "fallback";
      return () => { delete host.dataset.studioMaterial; };
    }
    const surface = document.createElement("canvas");
    const source = document.createElement("canvas");
    const ctx = source.getContext("2d"), visible = canvas.getContext("2d");
    let gl: WebGL2RenderingContext | null = null;
    let renderer: MultiPassRenderer | undefined;
    let texture: WebGLTexture | null = null;
    let frame = 0, disposed = false;
    const release = () => gl?.getExtension("WEBGL_lose_context")?.loseContext();
    const fallback = () => {
      host.dataset.studioMaterial = "fallback";
      visible?.clearRect(0, 0, canvas.width, canvas.height);
    };
    // Between two questions to the driver; a host that left (or a lost context) abandons the build.
    const nextCheck = () => new Promise<void>((resolve, reject) => setTimeout(() => {
      if (disposed || gl?.isContextLost()) reject(new Error("Playbar material abandoned")); else resolve();
    }, COMPILE_CHECK_MS));
    const build = async () => {
      const { transparentMain, capsuleAA, blurWeights } = material();
      const context = gl = surface.getContext("webgl2", { alpha: true, antialias: false, premultipliedAlpha: false });
      if (!context || !ctx || !visible || capsuleSdf === sdf || !transparentMain) {
        release(); fallback();
        return;
      }
      try {
        surface.width = 2; surface.height = 2;
        const built = await MultiPassRenderer.create(surface, [
          { name: "bgPass", shader: { vertex, fragment: include(bg).replace(
            "mainSDF(p1, p2, gl_FragCoord.xy)",
            "mainSDF(p1, p2, gl_FragCoord.xy + u_shadowPosition * u_dpr)",
          ) } },
          { name: "downsamplePass", shader: { vertex, fragment: downsampleShader }, inputs: { u_prevPassTexture: "bgPass" }, resolutionScale: .5 },
          { name: "vBlurPass", shader: { vertex, fragment: pairedGaussianShader("x", blurWeights) }, inputs: { u_prevPassTexture: "downsamplePass" }, resolutionScale: .5 },
          { name: "hBlurPass", shader: { vertex, fragment: pairedGaussianShader("y", blurWeights) }, inputs: { u_prevPassTexture: "vBlurPass" }, resolutionScale: .5 },
          { name: "mainPass", shader: { vertex, fragment: capsuleAA ?? transparentMain },
            inputs: { u_blurredBg: "hBlurPass", u_bg: "bgPass" }, outputToScreen: true },
        ], nextCheck);
        if (disposed) { built.dispose(); return; }
        renderer = built;
        texture = context.createTexture();
        if (!texture) throw Error("Playbar texture unavailable");
        context.activeTexture(context.TEXTURE0); context.bindTexture(context.TEXTURE_2D, texture);
        context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_S, context.CLAMP_TO_EDGE);
        context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_T, context.CLAMP_TO_EDGE);
        context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MIN_FILTER, context.LINEAR);
        context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MAG_FILTER, context.LINEAR);
        context.pixelStorei(context.UNPACK_FLIP_Y_WEBGL, 1);
      } catch (error) {
        if (disposed) return;
        fallback(); renderer?.dispose(); renderer = undefined; if (texture) context.deleteTexture(texture); texture = null; release();
        console.warn("Playbar WebGL:", error);
        return;
      }
      refresh();
    };
    const draw = () => {
      const g = gl;
      // A closed popover keeps the glass it last drew; it is drawn again the moment it opens (`data-closed` leaves).
      if (host.dataset.studioMaterial === "ready" && host.hasAttribute("data-closed")) return;
      if (disposed || !g || !ctx || !visible || !renderer || !texture || g.isContextLost()) return;
      const { preset, timestamp } = material();
      const bounds = canvas.getBoundingClientRect();
      const w = Math.max(2, Math.round(bounds.width));
      const cropH = Math.max(2, Math.round(bounds.height));
      const h = Math.max(600, cropH), offset = Math.floor((h - cropH) / 2);
      const top = bounds.top - offset, left = bounds.left;
      if (surface.width !== w || surface.height !== h) {
        surface.width = w; surface.height = h; renderer.resize(w, h);
        source.width = w; source.height = h;
      }
      if (canvas.width !== w || canvas.height !== cropH) { canvas.width = w; canvas.height = cropH; }
      visible.clearRect(0, 0, w, cropH);
      paintScene(ctx, host, left, top, w, h);
      const r = host.getBoundingClientRect();
      const lens = [r.left - left + r.width / 2, h - (r.top - top + r.height / 2), r.width, r.height];
      g.viewport(0, 0, w, h);
      g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, texture);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, source);
      renderer.setUniforms({
        u_resolution: [w, h], u_dpr: 1, u_playbarLens: lens,
        u_mouse: [w / 2, h / 2], u_mouseSpring: [w / 2, h / 2],
        u_shapeWidth: lens[2], u_shapeHeight: lens[3],
        u_shapeRadius: Math.min(lens[2], lens[3]) * .5 * preset.shapeRadius / 100,
        u_shapeRoundness: 2, u_mergeRate: preset.mergeRate, u_showShape1: 0,
        u_glareAngle: preset.glareAngle * Math.PI / 180,
      });
      renderer.render({
        bgPass: { u_bgType: preset.bgType, u_bgTexture: texture, u_bgTextureReady: 1,
          u_bgTextureRatio: w / h, u_shadowExpand: preset.shadowExpand,
          u_shadowFactor: preset.shadowFactor / 100,
          u_shadowPosition: [-preset.shadowPosition.x, -preset.shadowPosition.y] },
        mainPass: { u_tint: hostTint(host) ?? [preset.tint.r / 255, preset.tint.g / 255, preset.tint.b / 255, preset.tint.a],
          u_refThickness: preset.refThickness, u_refDistance: preset.refDistance,
          u_refFactor: preset.refFactor, u_refDispersion: preset.refDispersion,
          u_refFresnelRange: preset.refFresnelRange, u_refFresnelHardness: preset.refFresnelHardness / 100,
          u_refFresnelFactor: preset.refFresnelFactor / 100, u_glareRange: preset.glareRange,
          u_glareHardness: preset.glareHardness / 100, u_glareFactor: preset.glareFactor / 100,
          u_glareConvergence: preset.glareConvergence / 100,
          u_glareOppositeFactor: preset.glareOppositeFactor / 100, u_blurEdge: preset.blurEdge ? 1 : 0 },
      });
      // Copy immediately, before the WebGL drawing buffer may be discarded.
      visible.drawImage(surface, 0, offset, w, cropH, 0, 0, w, cropH);
      canvas.dataset.presetTimestamp = timestamp;
      canvas.dataset.engineReady = "true";
      host.dataset.studioMaterial = "ready";
    };
    const tick = () => {
      frame = 0;
      try { draw(); } catch (error) { fallback(); console.warn("Playbar draw:", error); }
    };
    // One draw per frame at most, and none while the tab is hidden (it is redrawn when the tab comes back).
    const refresh = () => { if (!frame && !disposed && !document.hidden) frame = requestAnimationFrame(tick); };
    const lost = (event: Event) => { event.preventDefault(); fallback(); };
    const resize = new ResizeObserver(refresh); resize.observe(host);
    const mutation = new MutationObserver(refresh);
    const scroller = document.querySelector(SCROLLER);
    if (scroller) mutation.observe(scroller, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
    // The theme changes the scene's colour and the tint.
    mutation.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    mutation.observe(host, { attributes: true, attributeFilter: ["data-closed"] });
    window.addEventListener("resize", refresh);
    window.addEventListener("scroll", refresh, { capture: true, passive: true });
    document.addEventListener("load", refresh, true);
    document.addEventListener("visibilitychange", refresh);
    surface.addEventListener("webglcontextlost", lost);
    const cancelBuild = afterFirstSound(() => { void build(); }, FIRST_SOUND_WAIT_MS);
    return () => {
      disposed = true; cancelBuild(); cancelAnimationFrame(frame); resize.disconnect(); mutation.disconnect();
      window.removeEventListener("resize", refresh); window.removeEventListener("scroll", refresh, true);
      document.removeEventListener("load", refresh, true); document.removeEventListener("visibilitychange", refresh);
      surface.removeEventListener("webglcontextlost", lost);
      renderer?.dispose(); if (texture) gl?.deleteTexture(texture); release(); delete host.dataset.studioMaterial;
    };
  }, [hostRef]);
  return <div className="bg-playbar-optics" aria-hidden="true"><canvas ref={display} draggable={false} /></div>;
}
