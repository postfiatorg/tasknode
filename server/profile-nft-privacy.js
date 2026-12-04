import { isIPv4 } from "node:net";
import { isAsciiDigit, isAsciiLetter, isIdentifierChar, isHex, textTokens } from "../shared/text-protocol.js";
import { hasPrivateLiterals } from "./inference-text.js";
import { PROFILE_NFT_RANK_GEAR, PROFILE_NFT_FACES, PROFILE_NFT_FEATURES } from "../shared/profile-nft-art.js";
import { loadPrompt } from "./prompt-registry.js";

const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const currencies = new Set(["pft", "usd", "usdc", "usdt", "eur", "gbp", "jpy", "btc", "eth", "xrp", "dollars", "euros", "pounds"]);
const scales = new Set(["k", "m", "b", "million", "billion", "thousand"]);
const letter = char => char.toLowerCase() !== char.toUpperCase();
const words = text => textTokens(text.normalize("NFKC"), char => letter(char) || isAsciiDigit(char)).map(token => token.value);

export function hasProfileNftPrivateLiteral(value) {
  if (hasPrivateLiterals(value)) return true;
  const text = value.normalize("NFKC");
  const identifiers = textTokens(text, char => isAsciiLetter(char) || isAsciiDigit(char));
  if (identifiers.some(({ value: token }) =>
    (token.length === 42 && token.toLowerCase().startsWith("pf") && isHex(token.slice(2))) ||
    (token.startsWith("r") && token.length >= 25 && token.length <= 35 && [...token].every(char => base58.includes(char))))) return true;
  for (const { value: token } of textTokens(text, char => isIdentifierChar(char) || "./\\".includes(char))) {
    if ((token.includes("/") || token.includes("\\")) && [...token].some(isAsciiLetter)) return true;
    const labels = token.split(".").filter(Boolean);
    if (isIPv4(labels.join("."))) return true;
    if (labels.length >= 2 && labels.at(-1).length >= 2 && [...labels.at(-1)].every(isAsciiLetter)) return true;
  }
  const currencySymbols = "$£€¥₹₿";
  for (const { start, end } of textTokens(text, isAsciiDigit)) {
    const before = text.slice(0, start).trimEnd();
    const after = text.slice(end).trimStart();
    if ((before && currencySymbols.includes(before.at(-1))) || (after && currencySymbols.includes(after[0]))) return true;
  }
  for (const { value: word, start, end } of textTokens(text.toLowerCase(), isAsciiLetter)) {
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
  ...faceVocabulary(),
  "none. No skin, eyes, nose or mouth anywhere; the head is entirely machine",
  loadPrompt("profile/operator_badge_spec_v1.md"), loadPrompt("profile/operator_badge_image_v1.md"),
];
const vocabulary = new Set(supplied.flatMap(text => [...phrases(words(text)), ...textTokens(text.toLowerCase()).map(token => token.value)]));

export function hasProfileNftSourceOverlap(fields, tasks) {
  const visual = new Set(fields.flatMap(text => [...phrases(words(text))]));
  const lower = fields.join("\n").toLowerCase();
  const copied = phrase => visual.has(phrase) && !vocabulary.has(phrase);
  for (const task of tasks) {
    for (const text of [task.title || "", task.description || ""]) {
      const tokens = words(text);
      for (let i = 0; i < tokens.length; i++) {
        if (i >= 2 && copied(tokens.slice(i-2, i+1).join(" ").toLowerCase())) return true;
        if (tokens[i][0] !== tokens[i][0].toLowerCase()) {
          if (copied(tokens[i].toLowerCase())) return true;
          if (i && tokens[i-1][0] !== tokens[i-1][0].toLowerCase() && copied(tokens.slice(i-1, i+1).join(" ").toLowerCase())) return true;
        }
      }
      for (const { value: token } of textTokens(text.toLowerCase())) {
        if (token.length >= 3 && !vocabulary.has(token) &&
          ([...token].some(isAsciiDigit) || token.includes("-") || token.includes("_")) && lower.includes(token)) return true;
      }
    }
  }
  return false;
}
