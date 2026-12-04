import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { validateProfileNftArtSpec, createProfileNftArtSpec } from "./profile-nft-art-spec.js";
import { hasProfileNftPrivateLiteral, hasProfileNftSourceOverlap } from "./profile-nft-privacy.js";
import { PROFILE_NFT_RANK_GEAR, PROFILE_NFT_FACES, PROFILE_NFT_FEATURES } from "../shared/profile-nft-art.js";

const fixture = JSON.parse(await readFile(new URL("../scripts/profile-nft-art-fixture.json", import.meta.url)));
const packet = (...tasks) => ({ tasks: tasks.map((task, i) => ({ ref: "work_" + (i+1), ...task })) });
const words = [
  "bolted", "brace", "mounted", "curved", "sharp", "clean", "solid", "thick", "thin", "smooth",
  "dark", "deep", "cold", "hard", "heavy", "narrow", "wide", "tall", "short", "small", "large",
  "upper", "lower", "inner", "outer", "vertical", "horizontal", "angled", "rounded", "boxy",
  "compact", "sleek", "rigid", "stiff", "matte", "metallic", "riveted", "brushed", "welded",
  "weathered", "scarred", "industrial", "mechanical", "optical", "thermal", "armored", "plated",
  "segmented", "jointed", "hinged", "vented", "slotted", "ribbed", "braided", "coiled", "looped",
  "panel", "panels", "plate", "plates", "casing", "frame", "bracket", "clamp", "strut", "latch",
  "hinge", "seam", "seams", "joint", "joints", "port", "ports", "socket", "module", "unit",
  "pod", "core", "node", "cell", "pack", "array", "mesh", "grille", "grate", "slot", "slit",
  "vent", "vents", "tube", "tubes", "pipe", "wire", "wires", "wiring", "cable", "cables",
  "conduit", "relay", "circuit", "sensor", "sensors", "scanner", "scope", "optic", "visor",
  "lens", "antenna", "aerial", "dish", "mast", "fin", "ridge", "crest", "guard", "shield",
  "mask", "helm", "helmet", "collar", "mantle", "jacket", "coat", "strap", "belt", "harness",
  "buckle", "rim", "edge", "line", "lines", "block", "blocks", "slab", "wedge", "strip", "band",
  "ring", "halo", "glow", "glowing", "lit", "dim", "bright", "pale", "dull", "muted", "shadow",
  "contrast", "outline", "silhouette", "surface", "finish", "texture", "metal", "alloy", "iron",
  "copper", "silver", "bronze", "chrome", "titanium", "carbon", "steel", "black", "grey", "white",
  "cheek", "cheekbone", "jaw", "jawline", "chin", "brow", "forehead", "temple", "skull", "crown",
  "neck", "throat", "shoulder", "shoulders", "chest", "torso", "head", "face", "eye", "eyes",
  "nose", "mouth", "ear", "hair", "skin", "left", "right", "center", "side", "front", "back",
  "build", "built", "fixed", "fitted", "set", "cast", "cut", "split", "worn", "marked", "lined",
  "running", "extending", "rising", "standing", "curving", "wrapping", "covering", "framing",
  "projecting", "protruding", "jutting", "sweeping", "arcing", "bolting", "resting", "hovering",
];
const kimiFields = [
  "A heavy angular sensor pod mounted to the viewer's right temple, jutting clear of the outline with a riveted steel casing. The upper brow and right cheekbone are brushed steel plate; the lower jaw and left cheek remain skin.",
  "The head is level and turned slightly to the viewer's right.",
  "A thick braided conduit running from beneath the pod into the collar, and a matte black chin strap along the jawline.",
  "Transparent background; nothing behind the figure.",
  "The single light sits inside the horizontal optical slit of the pod. Large casing panels are steel grey, while the collar, conduit, and strap are flat black.",
];
const kimi = { ...fixture, ...Object.fromEntries(["form","pose","details","environment","ink"].map((key,i) => [key,kimiFields[i]])) };
const tasks = [...[
  { title: "Mounted volume check on Fly worker", description: "Confirm disk free space." },
  { title: "Angular frontend cleanup", description: "Drop legacy module." },
  { title: "Pod restart alert tuning", description: "Silence brief blips." },
  { title: "Upper bound validation fix", description: "Clamp max items." },
  { title: "Lower latency RPC routing", description: "Prefer local peer." },
  { title: "Panel layout spacing tweak", description: "Align header buttons." },
  { title: "Horizontal scroll bug on mobile", description: "Fix overflow width." },
  { title: "Optical character recognition test", description: "Benchmark accuracy." },
  { title: "Matte theme color tokens", description: "Adjust contrast ratio." },
  { title: "Thick border style in table", description: "Match design system." },
  { title: "Braided stream merge helper", description: "Order events by timestamp." },
  { title: "Conduit worker startup script", description: "Add health probe." },
  { title: "Riveted design spec review", description: "Approve final layout." },
  { title: "Brushed up onboarding copy", description: "Clarify wallet steps." },
  { title: "Casing bug in handle lookup", description: "Normalize to lowercase." },
  { title: "Strap on extra telemetry tags", description: "Track route latency." },
], ...[
  { title: "Deploy validator node to testnet", description: "Configure systemd unit. Verify peering and sync." },
  { title: "Review PR for API rate limits", description: "Check burst window. Ensure postgres bucket updates cleanly." },
  { title: "Build weekly alignment report", description: "Summarize top contributors. Check scoring formula." },
  { title: "Fix wallet unlock dialog", description: "Clear stale state on cancel. Handle empty mnemonic." },
  { title: "Update docs for staking flow", description: "Explain delegation steps. Add screenshots." },
  { title: "Audit smart contract permissions", description: "Verify owner roles. Test pause and unpause." },
  { title: "Refactor task projection queries", description: "Remove duplicate joins. Lower latency under load." },
  { title: "Create monitoring dashboard", description: "Track queue depth and worker health. Alert on stall." },
  { title: "Write unit tests for bridge", description: "Cover edge cases. Check replay protection." },
  { title: "Brace for mainnet launch checklist", description: "Run dry run. Confirm backups and keys." },
], ...[
  "Bolted rack mount installation",
  "Brace matching refactor in editor",
  "Housing market research memo",
  "Angular telemetry widget fix",
  "Matte dark theme polish",
  "Metallic icon shader review",
  "Riveted chassis tolerance check",
  "Brushed aluminum enclosure quote",
  "Cranial nerve paper summary",
  "Visor UI overlay bug",
  "Circuit breaker retry logic",
  "Conduit proxy deployment",
  "Relay server uptime monitor",
  "Flange gasket CAD export",
  "Welded frame stress report",
  "Weathered concrete texture pack",
  "Monolithic service split plan",
  "Industrial IoT gateway audit",
  "Mechanical keyboard firmware",
  "Optical transceiver benchmark",
  "Thermal paste replacement",
  "Build high-contrast button style",
  "Fix non-blocking queue drain",
  "Test close-up portrait crop",
  "Update heavy-duty backup job",
  "Check well-worn migration path",
  "Draft mid-tier pricing spec",
  "Run pre-commit lint hook",
].map(title => ({title}))];

test("review corpus passes strict spec validation individually and as a member history", () => {
  assert.equal(words.length, 225);
  for (const word of words) {
    const cap = word[0].toUpperCase() + word.slice(1);
    validateProfileNftArtSpec({ ...fixture, ink: "The figure has a " + word + " detail on the side." },
      packet({ title: cap + " task item", description: "Done. " + cap + " review." }));
  }
  for (const spec of [fixture,kimi]) {
    for (const task of tasks) validateProfileNftArtSpec(spec, packet(task));
    validateProfileNftArtSpec(spec, packet(...tasks));
  }
  for (const [,prose,title] of [
  ["bolted", "A heavy bolted plate on the cheek", "Bolted rack mount installation"],
  ["brace", "A narrow steel jaw brace on the left", "Brace matching refactor"],
  ["angular", "An angular steel visor across the eyes", "Angular component migration"],
  ["matte", "Matte black casing around the collar", "Matte icon pack export"],
  ["metallic", "Metallic vents along the temple", "Metallic finish spec"],
  ["riveted", "Riveted steel plates over the brow", "Riveted enclosure CAD"],
  ["brushed", "Brushed grey steel across the jaw", "Brushed metal theme"],
  ["welded", "Welded seam down the left cheek", "Welded frame review"],
  ["weathered", "Weathered steel skull cap", "Weathered paint test"],
  ["industrial", "Industrial exhaust vent at the neck", "Industrial sensor calibration"],
  ["mechanical", "Mechanical shutter over one eye", "Mechanical keyboard layout"],
  ["optical", "Optical lens mounted at the brow", "Optical fiber routing"],
  ["thermal", "Thermal fins rising from the collar", "Thermal throttling fix"],
  ["circuit", "Dark circuit seam along the temple", "Circuit breaker timeout"],
  ["conduit", "Thick conduit curving to the collar", "Conduit service deploy"],
  ["relay", "A relay pod bolted to the skull", "Relay node monitoring"],
  ["high-contrast", "High-contrast flat shading on steel", "Build high-contrast cards"],
  ["heavy-duty", "Heavy-duty armored neck brace", "Test heavy-duty worker"],
  ["sub-task -> sub-dermal", "A sub-dermal implant ridge", "Create sub- task list"],
  ["v1- -> substring", "A v1-style collar", "Fix v1- migration"],
  ["non- -> substring", "A non-reflective plate", "Check non-blocking IO"],
]) validateProfileNftArtSpec({...fixture, ink: prose}, packet({title}));
});

test("literal formats and ordinary prose", () => {
  for (const literal of ["bc1q" + "a2".repeat(19), "npub1" + "q".repeat(58), "nsec1" + "q".repeat(58),
    "1" + "Ab2".repeat(11), "7" + "Bc3".repeat(14), "X" + "Cd4".repeat(15), "2001:db8::1",
    "2001:0db8:85a3:0000:0000:8a2e:0370:7334", "415-555-0199", "(415) 555-0199", "+1 415 555 0199", "123-45-6789",
    "2026-04-15", "50kPFT", "100 SOL", "100 CAD", "10 CHF", "250k", "localhost:8080", "host．example．org", "＄250,000",
    "user@example.org", "USD 500", "1.5 million dollars", "path/to/file", "C:\\fixture", "0x" + "ac".repeat(20)]) {
    assert.equal(hasProfileNftPrivateLiteral("Steel around " + literal + "."), true, literal);
  }
  for (const prose of ["A head/shoulders bust", "Flat black/grey armor", "An on/off toggle", "Cold steel armor.The visor",
    "Heavy plates, e.g. shoulder guards", "A v2.0 visor slit", "A 3.5mm jack", "16-bit pixel art portrait"]) {
    assert.equal(hasProfileNftPrivateLiteral(prose), false, prose);
  }
});
test("cross-field phrases, names and complete source tokens", () => {
  for (const [fields,title] of [[["Snow in the winter", "invoice rides high"], "Check the winter invoice"],
    [["steel acmes"], "Shipped Acme integration"], [["a square ridge"], "Integrate Square POS"],
    [["an alice vance crest"], "Alice Vance"], [["steel q3-2026 trim"], "Check q3-2026"]]) {
    assert.equal(hasProfileNftSourceOverlap(fields, [{title}]), true, title);
  }
  for (const title of ["Done. Bolted rack", "Done! Bolted rack", "Done: Bolted rack", "Done\n- Bolted rack"]) {
    assert.equal(hasProfileNftSourceOverlap(["A bolted jaw"], [{title}]), false);
  }
});
test("all software-authored gear, features and face combinations remain usable", () => {
  const {who, age, skin, build, hair} = PROFILE_NFT_FACES;
  const check = line => {
    assert.equal(hasProfileNftPrivateLiteral(line), false, line);
    assert.equal(hasProfileNftSourceOverlap([line], [{title:line}]), false, line);
  };
  for (const gear of PROFILE_NFT_RANK_GEAR) check(gear);
  for (const family of PROFILE_NFT_FEATURES.family) for (const side of PROFILE_NFT_FEATURES.side) check(family + ", on " + side);
  for (const w of who) for (const a of age) for (const s of skin) for (const b of build) for (const h of hair) check(`where skin shows, ${w}, ${a}, ${s} skin, ${b}, with ${h}`);
  check("none. No skin, eyes, nose or mouth anywhere; the head is entirely machine");
});
test("repair reviewed fields before rendering, without another model call", async () => {
  const spec = { ...fixture, form: "Steel around the winter", pose: "invoice on the left.", ink: "Engrave 100 CAD here." };
  let calls = 0;
  const result = await createProfileNftArtSpec({sourcePacket: packet({title:"Review the winter invoice"}), env:{VERCEL_KIMI_API_KEY:"fixture"},
    fetchImpl: async () => Response.json({choices:[{message:{content:JSON.stringify(++calls === 1 ? spec : {approved:true,findings:[],spec})}}]})});
  assert.equal(calls,2);
  assert.equal(result.artSpec.details,fixture.details);
  assert.ok(!result.prompt.includes("100 CAD") && !result.prompt.includes("invoice"));
});
