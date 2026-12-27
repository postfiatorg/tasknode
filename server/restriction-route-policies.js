import { bodyPolicy } from "./request-validation.js";

const tenMinutes = 10 * 60_000;

// Blacklist reinstatement, the airdrop spam flag and paid task requests.
export const restrictionRoutePolicies = [
  { id: "task_request_allowance", path: "/api/tasks/request-allowance", methods: ["GET"], auth: "session" },
  { id: "reinstatement_status", path: "/api/me/reinstatement", methods: ["GET"], auth: "session" },
  { id: "airdrop_spam", path: "/api/me/airdrop-spam", methods: ["GET", "POST"], auth: "session", rateLimit: { limit: 60, windowMs: tenMinutes }, body: bodyPolicy(12000, { allowUnknown: false, properties: { appeal: { type: "string", maxLength: 2000 } } }) },
  { id: "airdrop_spam_review", path: "/api/operator/airdrop-spam", methods: ["GET", "POST"], auth: "session", rateLimit: { limit: 60, windowMs: tenMinutes }, body: bodyPolicy(2000, { allowUnknown: false, properties: { id: { type: "string", maxLength: 60 } } }) },
  { id: "reinstatement_operator_queue", path: "/api/operator/blacklist", methods: ["GET"], auth: "session" },
  { id: "reinstatement_override", prefix: "/api/operator/blacklist/", methods: ["POST"], auth: "session", rateLimit: { limit: 50, windowMs: tenMinutes }, body: bodyPolicy(12000, { allowUnknown: false, properties: { reason: { type: "string", maxLength: 2000 } } }) },
];
