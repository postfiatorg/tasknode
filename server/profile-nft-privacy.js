import tlds from "tlds" with { type: "json" };
import { isIP } from "node:net";
import { isAsciiDigit, isAsciiLetter, isIdentifierChar, isHex, textTokens, isDecimalDigits, trimCharacters } from "../shared/text-protocol.js";
import { hasPrivateLiterals } from "./inference-text.js";
import { PROFILE_NFT_RANK_GEAR, PROFILE_NFT_FACES, PROFILE_NFT_FEATURES } from "../shared/profile-nft-art.js";
import { loadPrompt } from "./prompt-registry.js";

const hostSuffixes = new Set([...tlds, "local", "internal", "test", "example", "localhost", "invalid", "onion"]);
const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const currencies = new Set(["pft", "usd", "usdc", "usdt", "eur", "gbp", "jpy", "btc", "eth", "xrp", "sol", "cad", "chf", "dollars", "euros", "pounds"]);
const scales = new Set(["k", "m", "b", "million", "billion", "thousand"]);
const letter = char => char.toLowerCase() !== char.toUpperCase();
const words = text => textTokens(text.normalize("NFKC"), char => letter(char) || isAsciiDigit(char)).map(token => token.value);

// Checked-in, source-independent replacements. The renderer also gets the fixed gear,
// face and palette independently of these five fields.
export const profileNftSafeVisuals = {
  form: "A steel housing follows the contour of the head.",
  pose: "The figure faces slightly to one side.",
  details: "A narrow rim frames the visor.",
  environment: "The figure stands alone on transparency.",
  ink: "Flat grey plates surround a single accent light.",
};

function address(token) {
  const lower = token.toLowerCase();
  if (lower.length === 42 && lower.startsWith("pf") && isHex(lower.slice(2))) return true;
  if (["bc1", "tb1", "npub1", "nsec1"].some(prefix => lower.startsWith(prefix)) && token.length >= 25) return true;
  if (![...token].every(char => base58.includes(char))) return false;
  if ("r13".includes(token[0]) && token.length >= 25 && token.length <= 35) return true;
  return token.length >= 32 && token.length <= 55 && [...token].some(isAsciiDigit);
}

function networkOrFileLiteral(text) {
  for (const { value } of textTokens(text, c => isIdentifierChar(c) || "./\\:~".includes(c))) {
    const token = trimCharacters(value, ".", { start: false });
    if (token.startsWith("/") || token.startsWith("~/") || token.includes("\\") || token.split("/").length > 2) return true;
    const host = token.split("/")[0];
    const name = host.split(":")[0];
    if (isIP(host) || isIP(name) || (name.toLowerCase() === "localhost" && isDecimalDigits(host.slice(10)))) return true;
    const labels = name.split(".");
    const suffix = labels.at(-1).toLowerCase();
    // A DNS suffix distinguishes domain names from two prose sentences with a missing space.
    if (labels.length > 1 && labels[0] && hostSuffixes.has(suffix)) return true;
  }
  return false;
}

function numericLiteral(text) {
  for (const { value } of textTokens(text, c => isAsciiDigit(c) || c === "-")) {
    const parts = value.split("-");
    if (parts.every(isDecimalDigits) && ["4,2,2","3,2,4"].includes(parts.map(p => p.length).join(","))) return true;
  }
  for (const {value} of textTokens(text, c => isAsciiDigit(c) || "+()- ".includes(c))) {
    const digits = [...value].filter(isAsciiDigit).length;
    if (digits >= 10 && digits <= 15) return true;
  }
  return false;
}

export function hasProfileNftPrivateLiteral(value) {
  const text = value.normalize("NFKC");
  if (hasPrivateLiterals(text) || networkOrFileLiteral(text) || numericLiteral(text)) return true;
  if (textTokens(text, char => isAsciiLetter(char) || isAsciiDigit(char)).some(({value}) => address(value))) return true;
  const currencySymbols = "$£€¥₹₿";
  for (const { start, end } of textTokens(text, isAsciiDigit)) {
    const before = text.slice(0, start).trimEnd();
    const after = text.slice(end).trimStart();
    if ((before && currencySymbols.includes(before.at(-1))) || (after && currencySymbols.includes(after[0]))) return true;
  }
  for (const { value: word, start, end } of textTokens(text.toLowerCase(), isAsciiLetter)) {
    if (isAsciiDigit(text[start-1]) && (scales.has(word) || [...currencies].some(currency => word.endsWith(currency) && scales.has(word.slice(0, -currency.length))))) return true;
    if (!currencies.has(word)) continue;
    let prefix = text.slice(0, start).trimEnd().toLowerCase();
    const scale = textTokens(prefix, isAsciiLetter).at(-1);
    if (scale?.end === prefix.length && scales.has(scale.value)) prefix = prefix.slice(0, scale.start).trimEnd();
    if (isAsciiDigit(prefix.at(-1)) || isAsciiDigit(text.slice(end).trimStart()[0])) return true;
  }
  return false;
}

function phrases(tokens) {
  const result = new Set();
  for (let i = 0; i < tokens.length; i++) {
    for (let n = 1; n <= 3 && i + n <= tokens.length; n++) result.add(tokens.slice(i, i+n).join(" ").toLowerCase());
  }
  return result;
}

// Any three consecutive face words span at most three adjacent slots.
function faceVocabulary() {
  const { who, age, skin, build, hair } = PROFILE_NFT_FACES;
  const slots = [["where skin shows"], who, age, skin.map(value => value + " skin"), build, hair.map(value => "with " + value)];
  return slots.slice(0, -2).flatMap((first, i) =>
    first.flatMap(a => slots[i+1].flatMap(b => slots[i+2].map(c => [a, b, c].join(" ")))));
}

// Exempt complete sequences supplied by the art system. A private phrase cannot
// pass just because each of its words appears somewhere in the art vocabulary.
const supplied = [
  ...PROFILE_NFT_RANK_GEAR, ...PROFILE_NFT_FEATURES.family.flatMap(feature => PROFILE_NFT_FEATURES.side.map(side => feature + ", on " + side)),
  ...faceVocabulary(), Object.values(profileNftSafeVisuals).join(" "),
  "none. No skin, eyes, nose or mouth anywhere; the head is entirely machine",
  loadPrompt("profile/operator_badge_spec_v1.md"), loadPrompt("profile/operator_badge_image_v1.md"),
];
const vocabulary = new Set(supplied.flatMap(text => [...phrases(words(text)), ...textTokens(text.toLowerCase()).map(token => token.value)]));

export function hasProfileNftSourceOverlap(fields, tasks) {
  // Exact fallback strings were authored here. A member could have copied them
  // into a task, but rendering them cannot disclose anything about that task.
  if (fields.every(field => Object.values(profileNftSafeVisuals).includes(field))) return false;
  const visual = phrases(words(fields.join(" ")));
  const identifiers = new Set(fields.flatMap(field => textTokens(field.normalize("NFKC").toLowerCase()).map(token => token.value)));
  const copied = phrase => visual.has(phrase) && !vocabulary.has(phrase);
  const capitalized = word => word[0] !== word[0].toLowerCase();
  for (const task of tasks) {
    for (const source of [task.title || "", task.description || ""]) {
      const text = source.normalize("NFKC");
      const tokens = textTokens(text, c => letter(c) || isAsciiDigit(c));
      const titleCase = source === task.title && tokens.length > 2 && tokens.every(t => capitalized(t.value));
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const word = token.value.toLowerCase();
        if (i >= 2 && copied(tokens.slice(i-2,i+1).map(t => t.value.toLowerCase()).join(" "))) return true;
        if (!i || !capitalized(token.value)) continue;
        const prev = tokens[i-1];
        const gap = text.slice(prev.end, token.start);
        if ([...gap].some(c => ".!?:;\n•–—".includes(c)) || ["-", "*"].includes(gap.trim()) && gap.length > 1) continue;
        if (capitalized(prev.value) && !gap.trim() && copied(prev.value.toLowerCase() + " " + word)) return true;
        // A single mid-sentence capital can be a name. Do not infer an entity from
        // a title/sentence initial. Trusted complete system phrases remain exempt.
        const next = tokens[i+1]?.value;
        const acronymFollows = next?.length > 1 && next === next.toUpperCase();
        if ((!titleCase || acronymFollows) && (visual.has(word) || visual.has(word + "s"))) return true;
      }
      for (const { value: token } of textTokens(text.toLowerCase())) {
        if (!vocabulary.has(token) && identifiers.has(token) && (token.includes("_") || [...token].some(isAsciiDigit)) && token.length >= 3) return true;
      }
    }
  }
  return false;
}
