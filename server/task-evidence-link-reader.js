// Opens one evidence link the way the review worker does and reports only what
// the reviewer would get: an outcome, a count and a fixed message, never the
// page's text. task-evidence-link-check.js runs this file in a thread of its
// own, so a slow page cannot hold up the web server.
//
// The page is read by the worker's own processedEvidenceFromPayload. The request
// is made for the web server: public addresses only, with time and size limits.
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { classifyProcessedEvidenceArtifact, isPrivateIpAddress, parseGistUrl, processedEvidenceFromPayload } from "./task-review-evidence.js";
import { GIST_EXCERPT_MAX_CHARS, URL_EXCERPT_MAX_CHARS } from "./task-review-core.js";

const LINK_TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
const FEW_CHARACTERS = 300;

const decoders = { br: brotliDecompressSync, deflate: inflateSync, gzip: gunzipSync, "x-gzip": gunzipSync };
const count = (value) => Number(value || 0).toLocaleString("en-US");

export const couldNotCheck = { outcome: "unknown", message: "This link could not be checked here. The reviewer may still be able to open it." };

const blockedReasons = {
  unsupported_protocol: "Only http and https links are opened.",
  credentials_not_allowed: "Links that contain a username or password are not opened.",
  dns_lookup_failed: "This site's address could not be found.",
  dns_no_addresses: "This site's address could not be found.",
  invalid_url: "This is not a complete link. Include https://.",
};

// Each connection resolves the name itself and refuses a private answer.
export function publicAddressLookup(lookupFn = lookup) {
  return (hostname, options, callback) => {
    lookupFn(hostname, { all: true }).then((addresses) => {
      if (!addresses.length || addresses.some((entry) => isPrivateIpAddress(entry.address))) throw new Error("dns_private_ip_not_allowed");
      if (options?.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    }).catch(callback);
  };
}

// Some sites compress even when not asked to. The worker's fetch unpacks that, so this does too.
function unpacked(body, encoding = "", maxOutputLength) {
  const steps = String(encoding).toLowerCase().split(",").map((name) => name.trim()).filter((name) => name && name !== "identity").reverse();
  return steps.reduce((bytes, name) => {
    if (!decoders[name]) throw new Error("check_limit_encoding");
    try {
      return bytes.length ? decoders[name](bytes, { maxOutputLength }) : bytes;
    } catch (error) {
      throw error?.code === "ERR_BUFFER_TOO_LARGE" ? new Error("check_limit_size") : error;
    }
  }, body);
}

// limit: this check's own deadline. options.signal: the worker's deadline, which
// it applies only until the headers arrive.
export function boundedEvidenceFetch({ limit, lookupFn = lookup, connectLookup = publicAddressLookup(lookupFn), maxBytes = MAX_BYTES } = {}) {
  return (url, { headers = {}, signal } = {}) => new Promise((resolve, reject) => {
    const target = new URL(url);
    const open = target.protocol === "https:" ? httpsRequest : httpRequest;
    // A connection of its own: a reused one may already be closed by the site.
    const request = open(target, { agent: false, headers: { accept: "*/*", ...headers }, lookup: connectLookup });
    const stopWaiting = () => request.destroy(new Error("no_answer_in_time"));
    const stopReading = () => request.destroy(new Error("check_limit_time"));
    const finish = (settle, value) => {
      signal?.removeEventListener("abort", stopWaiting);
      limit?.removeEventListener("abort", stopReading);
      settle(value);
    };
    signal?.addEventListener("abort", stopWaiting, { once: true });
    limit?.addEventListener("abort", stopReading, { once: true });
    request.on("error", (error) => finish(reject, error));
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      finish(reject, new Error("unexpected_upgrade"));
    });
    request.on("response", (response) => {
      signal?.removeEventListener("abort", stopWaiting);
      const status = response.statusCode;
      const answer = (bytes) => finish(resolve, {
        status,
        ok: status >= 200 && status < 300,
        headers: { get: (name) => [response.headers[name.toLowerCase()] ?? ""].flat().join(", ") },
        text: async () => new TextDecoder().decode(bytes),
      });
      if (status >= 300 && status < 400) {
        answer(Buffer.alloc(0));
        response.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) request.destroy(new Error("check_limit_size"));
        else chunks.push(chunk);
      });
      response.on("error", (error) => finish(reject, error));
      response.on("end", () => {
        try {
          answer(unpacked(Buffer.concat(chunks), response.headers["content-encoding"], maxBytes));
        } catch (error) {
          finish(reject, error);
        }
      });
    });
    if (limit?.aborted) stopReading();
    request.end();
  });
}

function failure(fetched) {
  const error = String(fetched.error || "");
  const code = Number(fetched.http_status);
  if (error.includes("check_limit_size")) return { outcome: "unknown", message: `This page is over ${MAX_BYTES / 1024 / 1024} MB, too large to check here.` };
  if (error.includes("check_limit_time")) return { outcome: "unknown", message: "This page took too long to check here. The reviewer may still be able to open it." };
  if (error.includes("check_limit_encoding")) return couldNotCheck;
  if (error.includes("dns_private_ip_not_allowed") || (fetched.status === "blocked" && !blockedReasons[error])) {
    return { outcome: "failed", message: "This address is private or local, so it is not opened." };
  }
  if (fetched.status === "blocked") return { outcome: "failed", message: blockedReasons[error] };
  if (fetched.status === "http_error") {
    if (code === 404) return { outcome: "failed", message: "Page not found (404). A private page looks the same to the reviewer." };
    if (![401, 403, 429].includes(code)) return { outcome: "failed", message: `The site answered with an error (${code}).` };
    if (new URL(fetched.url).hostname === "api.github.com") {
      return { outcome: "unknown", message: `GitHub's API refused this server (${code}). It allows 60 signed-out reads an hour, and the reviewer reads it signed out too. Try again later, or use a github.com or raw.githubusercontent.com link.` };
    }
    return { outcome: "failed", message: `The site refused the request (${code}). It may need a sign-in, or be limiting visits.` };
  }
  if (["too_many_redirects", "redirect_not_followed"].includes(fetched.status)) return { outcome: "failed", message: "The link redirects in a way the reviewer does not follow. Use the final address." };
  if (error.includes("no_answer_in_time")) return { outcome: "failed", message: "The site did not answer within the reviewer's 8 seconds." };
  return { outcome: "failed", message: "The site did not answer." };
}

function openedMessage({ characters, cutOff, gist }) {
  if (cutOff && gist) return `The reviewer can open this gist and gets ${count(characters)} characters, but part of it is left out. Use fewer or shorter files.`;
  if (cutOff) return `The reviewer can open this, but gets only the first ${count(characters)} characters. Keep what matters above that point.`;
  if (characters < FEW_CHARACTERS) return `The reviewer can open this but finds ${characters ? `only ${count(characters)} characters of` : "no"} text. If you see more in a browser, the page loads it with JavaScript, which the reviewer does not run.`;
  return `The reviewer can open this and gets ${count(characters)} characters of text.`;
}

export async function readEvidenceLink(item, { lookupFn = lookup, connectLookup, fetchImpl, maxBytes, timeoutMs = LINK_TIMEOUT_MS } = {}) {
  let fetched;
  try {
    const review = await processedEvidenceFromPayload({ evidence_items: [item] }, {
      fetchImpl: fetchImpl || boundedEvidenceFetch({ limit: AbortSignal.timeout(timeoutMs), lookupFn, connectLookup, maxBytes }), lookupFn,
    });
    fetched = review.artifacts.find((artifact) => !artifact.source);
  } catch {
    return couldNotCheck;
  }
  if (!fetched) return couldNotCheck;
  if (classifyProcessedEvidenceArtifact(fetched)?.status !== "verified") return failure(fetched);
  const excerpt = String(fetched.excerpt || "");
  const gist = Boolean(parseGistUrl(item.value)) && fetched.file_count !== undefined;
  const cutOff = excerpt.length >= (gist ? GIST_EXCERPT_MAX_CHARS : URL_EXCERPT_MAX_CHARS)
    || (gist && (fetched.omitted_file_count > 0 || excerpt.includes("\n[truncated omitted_chars=")));
  return { outcome: "opened", characters: excerpt.length, cutOff, message: openedMessage({ characters: excerpt.length, cutOff, gist }) };
}

if (!isMainThread && Array.isArray(workerData?.evidenceLinks)) {
  await Promise.all(workerData.evidenceLinks.map(async (item) => {
    parentPort.postMessage({ index: item.index, result: await readEvidenceLink(item) });
  }));
  process.exit();
}
