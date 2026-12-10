export const MAX_ASSET = 5 * 1024 * 1024;

const FONT_SIGNATURES: [string, string][] = [
  ["wOF2", "font/woff2"],
  ["wOFF", "font/woff"],
  ["OTTO", "font/otf"],
  ["true", "font/ttf"],
  ["ttcf", "font/collection"],
  ["\u0000\u0001\u0000\u0000", "font/ttf"],
];

export function fontType(bytes: Uint8Array): string | null {
  const head = String.fromCharCode(...bytes.subarray(0, 4));
  return FONT_SIGNATURES.find(([signature]) => head === signature)?.[1] ?? null;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function headOf(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64.slice(0, 8)), (char) => char.charCodeAt(0));
}

export type Fetched = { ok: true; bytes: Uint8Array } | { ok: false; reason: string };

export async function fetchBytes(url: string, credentials: RequestCredentials): Promise<Fetched> {
  try {
    const response = await fetch(url, { credentials });
    if (!response.ok) return { ok: false, reason: `status ${response.status}` };
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_ASSET) return { ok: false, reason: "too big" };
    return { ok: true, bytes };
  } catch (error) {
    return { ok: false, reason: `fetch failed (${(error as Error).message})` };
  }
}

type RuleList = { cssRules?: CSSRuleList };

function collectFonts(rules: CSSRuleList, base: string, into: Set<string>) {
  for (const rule of rules) {
    if (rule.constructor.name === "CSSFontFaceRule" || rule.type === CSSRule.FONT_FACE_RULE) {
      const src = (rule as CSSFontFaceRule).style.getPropertyValue("src");
      for (const match of src.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/g)) {
        try {
          into.add(new URL(match[2]!, base).href);
        } catch {}
      }
    }
    const nested = (rule as RuleList).cssRules;
    const imported = (rule as CSSImportRule).styleSheet;
    if (nested) collectFonts(nested, base, into);
    if (imported) {
      try {
        collectFonts(imported.cssRules, imported.href ?? base, into);
      } catch {}
    }
  }
}

export function declaredFonts(doc: Document): Set<string> {
  const fonts = new Set<string>();
  for (const sheet of doc.styleSheets) {
    try {
      collectFonts(sheet.cssRules, sheet.href ?? doc.baseURI, fonts);
    } catch {}
  }
  return fonts;
}
