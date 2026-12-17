/**
 * Colour themes of the DOM renderer as data, so the resolver can check the
 * contrast that an emphasis rule will actually produce (see `DOM_RENDERER`).
 */
export type Token = "ink" | "paper" | "muted" | "accent" | "accent-2" | "highlight";
export type Theme = Record<Token, string>;

export const THEMES: Record<"light" | "dark", Theme> = {
  light: { ink: "#1d1b18", paper: "#fbfaf7", muted: "#6b6760", accent: "#2f5fb3", "accent-2": "#dbe6fb", highlight: "#ffe9a8" },
  dark: { ink: "#ece8e1", paper: "#1b1a18", muted: "#a19c93", accent: "#8fb3ff", "accent-2": "#26324a", highlight: "#5a4a12" },
};

export const themeVars = (t: Theme) => Object.entries(t).map(([k, v]) => `--rf-${k}: ${v};`).join(" ");

type RGB = [number, number, number];
const rgb = (hex: string): RGB => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as RGB;
const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]: RGB) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
/** WCAG 2.x contrast ratio. */
export function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
/** `color-mix(in srgb, fg p%, transparent)` composited over bg, as the emphasis CSS draws it. */
const over = (fg: RGB, bg: RGB, alpha: number): RGB => fg.map((c, i) => c * alpha + bg[i]! * (1 - alpha)) as RGB;

/** Text colour and background a paint style produces in a theme, mirroring `emphasisCss`. */
export function paintedColours(t: Theme, style: Record<string, string | number | boolean>): { fg: RGB; bg: RGB } | null {
  const touches = "color" in style || "background" in style || "opacity" in style;
  if (!touches) return null;
  const bg = rgb(t[(typeof style.background === "string" ? style.background : "paper") as Token]);
  const base = rgb(t[(typeof style.color === "string" ? style.color : "ink") as Token]);
  const fg = typeof style.color !== "string" && typeof style.opacity === "number" ? over(base, bg, style.opacity) : base;
  return { fg, bg };
}

export function lowestContrast(style: Record<string, string | number | boolean>): { ratio: number; theme: string } | null {
  let worst: { ratio: number; theme: string } | null = null;
  for (const [name, t] of Object.entries(THEMES)) {
    const c = paintedColours(t, style);
    if (!c) return null;
    const ratio = contrast(c.fg, c.bg);
    if (!worst || ratio < worst.ratio) worst = { ratio, theme: name };
  }
  return worst;
}
