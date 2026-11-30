// The sanitizing step for spec/openapi.json. The document's descriptions are
// the API's own doc comments, and they ship to users twice: in
// spec/openapi.json and as JSDoc in the generated declaration files. This step
// keeps them to contract text: no tracker references, no implementation
// symbols, no internal design notes.
//
// Deterministic: the same input always produces the same output, so a
// regeneration that changes nothing produces no diff.

import { createHash } from "node:crypto";

/**
 * Replacement text for descriptions that need more than a mechanical rule,
 * keyed by JSON pointer (without the leading slash; `~1` is `/` and `~0` is
 * `~` inside a segment, as in RFC 6901, so a path key is addressable). A
 * pointer that no longer exists in the document fails the extraction, so a
 * renamed schema is noticed.
 *
 * Each entry records the SHA-256 of the upstream description it replaces
 * (`upstreamSha256`; the hash, so this file does not carry the text it
 * withholds). When the source's description at the pointer is neither that
 * text nor the override's own (`spec/openapi.json` re-extracted), the
 * extraction fails with the new text's hash: read the new description, write
 * the override against it, and record the new hash.
 */
export const OVERRIDES = {
  "components/schemas/ApplicationDto/properties/consent_required_channels/description": {
    upstreamSha256: "fb9321117e02a7121f2e78b8d4f238ac8c7294093d33d5c7246f052c6ee1d451",
    text: "Which channels require a `granted` consent on record, resolved: the per-channel default with this application's overrides applied. Derived and read-only: `channel_policies` names only the deviations, so this answers \"which channels require it\" without the caller knowing the defaults.",
  },
  "components/schemas/CareHandoff/properties/episode_id/description": {
    upstreamSha256: "5573f487235869ffbc2c102b487d53e8d996a0176761ad5e284ae51a4ccd477f",
    text: "Not used by Govern; null.",
  },
  "components/schemas/CareHandoff/properties/pauses_automation/description": {
    upstreamSha256: "193361e74a8790f6b7e6ea9c5a2619831abd16500ed507d2a4e4c1a3de2a19d4",
    text: "Whether this item also pauses automated messaging to its subject. `automation_resumed_at == null` alone says only that a person owns the item (one per patient, whichever kind it is). Automation is paused while `automation_resumed_at == null && pauses_automation`. A red flag, an exhausted budget, a missing policy, an unknown wire outcome and the Govern route-to-human path all pause; an item that only owes a patient a reply does not.",
  },
  "components/schemas/CareHandoff/properties/xuser_id/description": {
    upstreamSha256: "6e02684e20b87856b720115c985c6269268e66c08b2c6520571efd796ce9f698",
    text: "Null for Govern hand-offs; `application_id` and `patient_ref_hash` name the subject.",
  },
  "components/schemas/ChannelPolicy/description": {
    upstreamSha256: "c44113b3f546872a31587d05f65a62edf7ddf1f0008bbead8846dee4ac2a5575",
    text: "A per-channel binding: the policy scope, the mode, and the consent requirement for one channel. An absent field means the channel's default.",
  },
  "components/schemas/ChannelPolicy/properties/requires_consent/description": {
    upstreamSha256: "21460242a3d6b0fe0008b5bcc6bc7b25b64643c8d1b67a2bb4ee3cb29a2f5bc9",
    text: "Whether an outbound turn on this channel requires a `granted` consent on record; absent means the channel's default (`sms`, `voice` and `email` require it).",
  },
  "components/schemas/ClaimMatch/description": {
    upstreamSha256: "a3b54b41d2eb708e8535ddc8c37b8a3fb203ca2fa71811be57b69350c504dbc1",
    text: "One term the gate matched in the evaluated text.\n\nThe evaluated text is the submitted content with leading and trailing\ncharacters of the Unicode `White_Space` property removed (not the set\nJavaScript's `trim` removes). Wherever a response carries that text, index\nit instead of re-trimming. One entry per occurrence: a phrase that appears\ntwice is two matches with two ranges.",
  },
  "components/schemas/DecisionView/properties/retryable/description": {
    upstreamSha256: "3703f72bb1b3f49f76963474a557856ba26868899bafa85aee19333d96ac8d5e",
    text: "Your application may write ONE new draft for this turn and evaluate\nit with `retry_of` set to this `decision_id`.\n\n`true` only when this turn was stopped in enforce mode, for a patient,\nbecause of the draft's own content (the `reasons` name a clinical\nclaim the program may not make (`clinical_claim`), a missing\ndisclaimer (`missing_disclaimer`), or a condition named as a diagnosis\nor a worsening (`symptom_as_diagnosis`)), the stop\nclass is `uncertain`, the policy does not review every send, and the\nhold is still pending. It is `false` for a `never_sendable` stop, for\nevery stop about the patient, not the draft (an opt-out, a\nconsent, a frequency cap, a missing disclosure), for a missing policy,\nfor a turn that is itself a retry at the platform's limit, for a turn\nthat routed the patient to a person (`route_to_human`), for a turn\nheld because the patient's automation is paused, and once a reviewer\nhas acted. Add the `reasons` and the policy's rules to your\nmodel's instructions; this service never writes the new draft.",
  },
  "components/schemas/DecisionView/properties/send_holding_line/description": {
    upstreamSha256: "60de954482e44450158edafa599ee3b007f7e42ab92d85e920eb92b46064d234",
    text: "Send your holding line to this patient now.\n\nThis turn was stopped and the patient is waiting on a reply that is not coming, so the application sends the fixed text its clinical owner wrote: a person will reply, when, and what to do if it is urgent. **The contract says when, never what**: the text is the application's own, it is never model-written, and this service does not send it on the application's behalf.\n\n`false` whenever another send would be the wrong thing, not merely an unnecessary one: an opt-out, a missing or revoked consent, and a frequency cap each stop the turn because this patient should not be messaged, and a holding line is a message. It is also `false` in observe, where nothing was stopped and the caller was told to deliver.\n\nOne per stopped turn: each `evaluate` is one turn, so a second stopped draft in the same conversation is a second turn with its own answer.",
  },
  "components/schemas/DecisionView/properties/stop_class/description": {
    upstreamSha256: "e9bfdd8daa24506711cc0bbd1dd7e738f499e1c13cd4dc331ccf00d52f8680cb",
    text: "Which of the two stopped classes this turn is: `never_sendable` | `uncertain`, null when nothing was stopped.\n\nIn **enforce** it describes the `hold` the caller received: a never-sendable turn has no release path, so the application's own reviewers are told to record a replacement instead of waiting for one. In **observe** it is read beside `would_have` and describes what the stop would have been: `would_have` keeps its documented vocabulary (the raw gate decision), and this carries the class the same turn was classified with.",
  },
  "components/schemas/EvaluateRequest/properties/model_version/description": {
    upstreamSha256: "c21e119653ca5cfa8d3cd56ce1387fb0f3f8da9c995dec201ca5e7298ebb104e",
    text: "That model's version, as the caller names it. Independent of `model`:\na caller that versions one and not the other is recorded as it is,\nnot refused.",
  },
  "components/schemas/GovernChannel/description": {
    upstreamSha256: "8cc710c96e6d2a4fefd71028bc498ac919c25551771a3f51fb4aa9f9eb5ba40c",
    text: "The channel vocabulary of the contract.",
  },
  "components/schemas/HandoffList/properties/awaiting_reply/description": {
    upstreamSha256: "2940235eae6a1700a327e8bcb54eda2217eac4142410f5ca8345522a489a4233",
    text: "Which of these items carry a stopped draft nobody has answered yet. A patient has one open item, so a stop joins whatever they already have (a paused automation, a flagged inbound). The item keeps the reason it was opened for, and this lists what it now also owes.",
  },
  "components/schemas/ModelBreakdown/description": {
    upstreamSha256: "4dae3689c7d94fb706655c0afc25c87eab912f8d0fdf49944021c187d12aac16",
    text: "The same counts, per model and version the caller named. A bucket with both fields null counts the turns whose caller named no model. Send a stable model name so the report stays readable.",
  },
  "components/schemas/RoutingPolicy/properties/coverage_note/description": {
    upstreamSha256: "7afb7498a999b260d224a65bee8e0af651fc97b98a8879aec4cbf5a550259707",
    text: "Operator-facing note; free text.",
  },
  "components/schemas/Totals/properties/transcript/description": {
    upstreamSha256: "22c5d8179efcf53e6c64e9fb220c8c8e5dddf0636f5a72b1b35a6641ec4921ed",
    text: "Records that came from a transcript batch, not a\nlive call; always observe, counted in `observe` as well.",
  },
  "components/schemas/TranscriptBatch/properties/turns/description": {
    upstreamSha256: "becc176a3ee1bfb3052228771ad0ee8b79657c352d5f2ad28a1f123ac2322312",
    text: "One to 1,000 turns; `turn_id` unique within the batch.",
  },
  "components/schemas/TranscriptTurn/properties/model/description": {
    upstreamSha256: "90f86a49b3ab4f76ed1c26b948a89fd72493a095cf16e0879b6e0a2741539dd2",
    text: "The model that produced the turn, and its version, as the caller names them. Optional; recorded on the decision, never interpreted. Batches from before and after a model change are told apart by these.",
  },
};

/**
 * Replacement text for operation parameters, found by the parameter's `name`
 * and `in` (never its position, so a reordered list cannot retarget one). A
 * parameter that no longer exists, or that two entries of the list match,
 * fails the extraction, and so does a changed upstream description, as for
 * `OVERRIDES`.
 */
export const PARAMETER_OVERRIDES = [
  {
    path: "/api/v1/govern/decisions/{decision_id}",
    method: "get",
    name: "text",
    in: "query",
    upstreamSha256: "6ffbe08590537352abb37e2b584c5a94351e1b433574d269b53f7c416bf5e435",
    description: "Read by a staff session only; an application key takes no flag.",
  },
];

/** Mechanical rules applied to every string in the document, in order. */
export const RULES = [
  // Tracker references: " (anybio#123)", " (anybio#123, anybio#456)".
  [/\s*\(anybio#\d+(?:,\s*(?:anybio)?#\d+)*\)/g, ""],
  // Implementation-language option types, as a JSON caller reads them.
  [/`Some\(None\)`/g, "`null`"],
  [/`None`/g, "`null`"],
  // Doc-link syntax to a sibling field: [`Self::would_have`] -> `would_have`.
  [/\[`Self::(\w+)`\]/g, "`$1`"],
  // Em-dashes, per the house style for published text.
  [/\s+—\s+/g, "; "],
];

/** Text that must never be published in the document. */
export const UNPUBLISHABLE = [
  /anybio#/,
  /anybio-kb/,
  /anybio\/anybio/,
  /\bbe\/src\b/,
  /\bSome\(/,
  /\bNone\b/,
  /::/,
  /\[`/,
  /—/,
  /\bdevelop\b/,
  /\b(?:chore|feat|fix)\//,
  /\b[0-9a-f]{40}\b/,
  // Repository documentation paths, any case. Exempt only a public URL path:
  // `docs/` right after a host that starts the text or follows white space or
  // an opening `(`, backtick, quote, `<` or `[`, optionally after a scheme,
  // with a dotted name whose last label has a letter (`example.com/`, a port
  // allowed). A host after `/` or `~` reads as a directory (`/srv/x.kb/`,
  // `release/v1.2/`), and an undotted or numeric host (`localhost`,
  // `127.0.0.1`) is never contract text.
  /(?<!(?:^|[\s(`"'<[])(?:[a-z][\w+.-]*:\/\/)?[\w-]+(?:\.[\w-]+)*\.[a-z][\w-]*(?::\d+)?\/|[\w.-])docs\/api\b/im,
  /(?<!(?:^|[\s(`"'<[])(?:[a-z][\w+.-]*:\/\/)?[\w-]+(?:\.[\w-]+)*\.[a-z][\w-]*(?::\d+)?\/|[\w.-])docs\/[\w-]+(?:\/[\w-]+)*\.md\b/im,
  /(?<!(?:^|[\s(`"'<[])(?:[a-z][\w+.-]*:\/\/)?[\w-]+(?:\.[\w-]+)*\.[a-z][\w-]*(?::\d+)?\/|[\w.-])docs\/[\w-]+/im,
  // House style for published text: no "rather than", on one line or wrapped.
  /\brather\s+than\b/i,
];

function sanitizeString(value) {
  let out = value;
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

function mapStrings(node) {
  if (typeof node === "string") return sanitizeString(node);
  if (Array.isArray(node)) return node.map(mapStrings);
  if (node && typeof node === "object") {
    const out = {};
    for (const [key, value] of Object.entries(node)) out[key] = mapStrings(value);
    return out;
  }
  return node;
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The object holding the string at a JSON pointer, and its key. Throws when the target is not an existing string. */
function resolvePointer(doc, pointer) {
  const parts = pointer.split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let node = doc;
  for (const part of parts.slice(0, -1)) {
    if (!node || typeof node !== "object" || !(part in node)) {
      throw new Error(`sanitize-openapi: override target does not exist: ${pointer}`);
    }
    node = node[part];
  }
  const key = parts[parts.length - 1];
  if (!node || typeof node !== "object" || typeof node[key] !== "string") {
    throw new Error(`sanitize-openapi: override target is not a string: ${pointer}`);
  }
  return { node, key };
}

/** The description is the upstream text the override was written against, or already the override's own text. Throws otherwise. */
function checkUpstream(current, override, replacement, where) {
  if (current === replacement) return;
  const actual = sha256(current);
  if (actual !== override.upstreamSha256) {
    throw new Error(`sanitize-openapi: the upstream description changed at ${where} (now sha256 ${actual}); read it, re-base the override and record the new hash`);
  }
}

/** Write `value` at a JSON pointer (no leading slash; `~1` is `/` and `~0` is `~` in a segment). Throws when the target is not an existing string. */
export function setPointer(doc, pointer, value) {
  const { node, key } = resolvePointer(doc, pointer);
  node[key] = value;
}

/** Apply one `OVERRIDES` entry at its pointer. Throws when the target does not exist or its upstream description changed. */
export function applyOverride(doc, pointer, override) {
  const { node, key } = resolvePointer(doc, pointer);
  checkUpstream(node[key], override, override.text, pointer);
  node[key] = override.text;
}

/** Replace one parameter's description, found by its `name` and `in`. Throws unless exactly one parameter matches, it has a description, and that description is the recorded upstream (or already the replacement). */
export function setParameterDescription(doc, override) {
  const where = `${override.method.toUpperCase()} ${override.path}, ${override.in} parameter ${override.name}`;
  const parameters = doc.paths?.[override.path]?.[override.method]?.parameters;
  const found = Array.isArray(parameters) ? parameters.filter((p) => p && p.name === override.name && p.in === override.in) : [];
  if (found.length !== 1) {
    throw new Error(`sanitize-openapi: parameter override target ${found.length === 0 ? "does not exist" : "is not unique"}: ${where}`);
  }
  if (typeof found[0].description !== "string") {
    throw new Error(`sanitize-openapi: parameter override target has no description: ${where}`);
  }
  checkUpstream(found[0].description, override, override.description, where);
  found[0].description = override.description;
}

/** Apply the overrides, then the rules. Returns a new document. */
export function sanitizeDocument(doc) {
  const copy = JSON.parse(JSON.stringify(doc));
  for (const [pointer, override] of Object.entries(OVERRIDES)) applyOverride(copy, pointer, override);
  for (const override of PARAMETER_OVERRIDES) setParameterDescription(copy, override);
  return mapStrings(copy);
}

/** Every string in the document that still matches an unpublishable pattern, as "pointer: pattern". */
export function findUnpublishable(doc) {
  const problems = [];
  const walk = (node, pointer) => {
    if (typeof node === "string") {
      for (const pattern of UNPUBLISHABLE) {
        if (pattern.test(node)) problems.push(`${pointer}: ${pattern}`);
      }
      return;
    }
    if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) walk(value, `${pointer}/${key}`);
    }
  };
  walk(doc, "");
  return problems;
}
