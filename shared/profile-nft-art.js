export const PROFILE_NFT_TITLE = "Profile Pic NFT";
export const PROFILE_NFT_CREATURES = Object.freeze([
  "Civilian", "Recruit", "Trooper", "Shock Trooper", "Heavy", "Endurance Unit",
  "Overwatch", "Architect", "Commander", "Replicator", "Legion", "Sovereign",
]);
export const PROFILE_NFT_ART_VERSION = "pft-operator-v1";
// OpenAI Images model for the isolated renderer. GPT Image 2.5 Sunburst
// (2026-09-08) is the premium/edit-precision variant; Flare is the fast one.
export const PROFILE_NFT_IMAGE_MODEL = "gpt-image-2.5-sunburst";
export const PROFILE_NFT_COLORS = Object.freeze(["red", "green", "black", "blue", "white"]);
export const PROFILE_NFT_MOMENTUM = Object.freeze(["still", "building", "rapid", "relentless"]);

// The badge is finished in code (server/profile-nft-badge.js), so every member's
// picture shares one grid, one palette and one frame. The five member colors
// are the brand colors; the figure palette is neutral so only they carry hue.
export const PROFILE_NFT_BADGE = Object.freeze({
  grid: 64, scale: 16,
  colors: Object.freeze({ red: "#e0161b", green: "#1f9e33", black: "#101013", blue: "#0b5cff", white: "#efefe9" }),
  figure: Object.freeze([
    "#08080a", "#1d1f24", "#33363d", "#4d5159", "#6c717b", "#9096a0", "#bcc1c9", "#e4e7ea",
    "#3d2a22", "#6b4634", "#9a6a4c", "#c4946e", "#e3bd98",
    "#4c5238", "#6f4630",
  ]),
  frame: "#08080a", outline: "#08080a", dim: "#33363d",
});

// Gear is fixed per rank here, not written afresh by a model for each member,
// so a rank looks the same on everyone and members differ by face, feature and color.
export const PROFILE_NFT_RANK_GEAR = Object.freeze([
  "plain everyday collar and jacket, bare head, no equipment",
  "plain dark fatigues with a low collar, bare head, one small implant stud at the temple",
  "segmented shoulder armor and a chest plate, bare head",
  "heavy shoulder armor, an armored collar and an open-face helmet shell",
  "massive uneven shoulder armor, one shoulder twice the size of the other, bare head",
  "massive shoulder armor with two thick life-support hoses running into the collar",
  "shoulder armor and a tall sensor mast rising from one side of the head",
  "no armor: a dark coat with a very high stiff collar",
  "a long coat over armor, a tall rigid collar and a crown-like sensor band across the brow",
  "a commander's high collar, with two smaller identical copies of the same head behind the shoulders",
  "a machine torso with five jointed arms fanning out behind the head",
  "a smooth faceless helm and a plain high mantle; nothing else",
]);
// The fictional face is drawn from a hash of the approved art spec, never from
// anything about the person, so the collection is varied without profiling anyone.
export const PROFILE_NFT_FACES = Object.freeze({
  who: ["a man", "a woman"],
  age: ["young", "middle-aged", "old"],
  skin: ["deep brown", "brown", "olive", "tan", "pale", "ashen"],
  build: ["gaunt", "heavy-jawed", "narrow", "broad"],
  hair: ["a shaved head", "a buzz cut", "a short crop", "slicked-back hair", "a single strip of hair", "tight braids tied back", "long hair tied back", "a bald, scarred scalp"],
});
