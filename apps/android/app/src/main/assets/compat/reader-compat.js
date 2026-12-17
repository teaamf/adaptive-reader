// Android wrapper only: stand-ins for browser features that an old system
// WebView lacks. Each one is installed only when the feature is missing, and
// every missing feature is reported (window.ReaderCompat, the console, and a
// notice bar), because the reader is then degraded, not equivalent.
// Never part of the shared build or the reading engine.
(function () {
  "use strict";
  var missing = [];

  if (typeof window.structuredClone !== "function") {
    missing.push("structuredClone (stand-in installed)");
    window.structuredClone = function structuredClone(value) {
      var seen = new Map();
      function fail(v) { throw new DOMException(Object.prototype.toString.call(v) + " could not be cloned.", "DataCloneError"); }
      function clone(v) {
        if (v === null || (typeof v !== "object" && typeof v !== "function")) {
          if (typeof v === "symbol") fail(v);
          return v;
        }
        if (typeof v === "function") fail(v);
        if (seen.has(v)) return seen.get(v);
        var out, tag = Object.prototype.toString.call(v);
        if (tag === "[object Date]") { out = new Date(v.getTime()); seen.set(v, out); return out; }
        if (tag === "[object RegExp]") { out = new RegExp(v.source, v.flags); seen.set(v, out); return out; }
        if (tag === "[object Boolean]" || tag === "[object Number]" || tag === "[object String]") { out = Object(v.valueOf()); seen.set(v, out); return out; }
        if (v instanceof ArrayBuffer) { out = v.slice(0); seen.set(v, out); return out; }
        if (ArrayBuffer.isView(v)) { out = new v.constructor(clone(v.buffer), v.byteOffset, v instanceof DataView ? v.byteLength : v.length); seen.set(v, out); return out; }
        if (v instanceof Map) { out = new Map(); seen.set(v, out); v.forEach(function (val, key) { out.set(clone(key), clone(val)); }); return out; }
        if (v instanceof Set) { out = new Set(); seen.set(v, out); v.forEach(function (val) { out.add(clone(val)); }); return out; }
        if (v instanceof Error) { out = new Error(v.message); out.name = v.name; seen.set(v, out); return out; }
        if (typeof Blob !== "undefined" && v instanceof Blob) return v; // immutable
        if (tag === "[object WeakMap]" || tag === "[object WeakSet]" || tag === "[object Promise]" || (typeof Node !== "undefined" && v instanceof Node)) fail(v);
        out = Array.isArray(v) ? new Array(v.length) : {};
        seen.set(v, out);
        Object.keys(v).forEach(function (k) { out[k] = clone(v[k]); });
        return out;
      }
      return clone(value);
    };
  }

  if (typeof window.Highlight !== "function" || !(window.CSS && CSS.highlights)) {
    missing.push("CSS Custom Highlight API (emphasis is NOT shown)");
    // Accepts the calls so the reader runs; nothing is painted.
    var H = function Highlight() { var s = new Set(arguments); s.priority = 0; s.type = "highlight"; return s; };
    window.Highlight = H;
    try { Object.defineProperty(window.CSS, "highlights", { value: new Map(), configurable: true }); } catch (e) { missing.push("CSS.highlights stand-in failed: " + e); }
  }

  var css = [];
  if (!CSS.supports("height", "100dvh")) {
    missing.push("dvh units (100vh used)");
    css.push(".lab,.std{height:100vh}.overlay .report{max-height:45vh}.report{max-height:30vh}.sheet{max-height:min(70vh,calc(100vh - 140px))}");
  }
  if (!CSS.supports("color", "color-mix(in srgb, red 50%, blue)")) missing.push("color-mix() (some tints and emphasis opacity not shown)");
  if (!("inert" in HTMLElement.prototype)) {
    missing.push("inert (approximated: no pointer input under open sheets; keyboard focus not blocked)");
    css.push("[inert]{pointer-events:none;-webkit-user-select:none;user-select:none}");
  }

  window.ReaderCompat = { missing: missing };
  if (!missing.length) return;
  console.warn("reader-compat: this WebView lacks " + missing.join("; "));
  function install() {
    if (css.length) { var st = document.createElement("style"); st.textContent = css.join("\n"); document.head.appendChild(st); }
    var bar = document.createElement("div");
    bar.setAttribute("role", "status");
    bar.setAttribute("data-testid", "compat-notice");
    bar.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#fff;color:#000;border-top:2px solid #000;font:14px/1.35 sans-serif;padding:8px 12px";
    bar.textContent = "Old Android System WebView: " + missing.join("; ") + ". Update Android System WebView from Google Play. Tap to hide (hides itself after 20 s).";
    bar.addEventListener("click", function () { bar.remove(); });
    document.body.appendChild(bar);
    setTimeout(function () { bar.remove(); }, 20000); // it overlays controls, so it must not stay
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install); else install();
})();
