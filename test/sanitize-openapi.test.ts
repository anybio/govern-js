import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { OVERRIDES, applyOverride, findUnpublishable, sanitizeDocument, setParameterDescription, setPointer } from "../scripts/lib/sanitize-openapi.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

describe("the sanitizer's override targets", () => {
  it("setPointer decodes ~1 and ~0 inside a segment, and refuses a target that does not exist", () => {
    const doc = { paths: { "/api/v1/x/{id}": { get: { description: "old" } } }, "a~b": { description: "old" } };
    setPointer(doc, "paths/~1api~1v1~1x~1{id}/get/description", "new");
    setPointer(doc, "a~0b/description", "new");
    expect(doc.paths["/api/v1/x/{id}"].get.description).toBe("new");
    expect(doc["a~b"].description).toBe("new");
    expect(() => setPointer(doc, "paths/api/get/description", "x")).toThrow(/does not exist/);
  });

  it("setParameterDescription finds a parameter by name and location, whatever its position", () => {
    const override = { path: "/x", method: "get", name: "text", in: "query", upstreamSha256: sha256("old"), description: "new" };
    const parameters = [
      { name: "text", in: "query", description: "old" },
      { name: "decision_id", in: "path", description: "Decision id" },
    ];
    const doc = { paths: { "/x": { get: { parameters } } } };
    setParameterDescription(doc, override);
    expect(parameters.map((p) => p.description)).toEqual(["new", "Decision id"]);

    const missing = { paths: { "/x": { get: { parameters: [{ name: "text", in: "path", description: "old" }] } } } };
    expect(() => setParameterDescription(missing, override)).toThrow(/does not exist/);
    const twice = { paths: { "/x": { get: { parameters: [{ name: "text", in: "query", description: "old" }, { name: "text", in: "query", description: "old" }] } } } };
    expect(() => setParameterDescription(twice, override)).toThrow(/not unique/);
    const changed = { paths: { "/x": { get: { parameters: [{ name: "text", in: "query", description: "old, then edited upstream" }] } } } };
    expect(() => setParameterDescription(changed, override)).toThrow(/upstream description changed/);
  });

  it("an override applies to the upstream text it was written against, and to its own text again", () => {
    const override = { upstreamSha256: sha256("upstream"), text: "ours" };
    const fresh = { description: "upstream" };
    applyOverride(fresh, "description", override);
    expect(fresh.description).toBe("ours");
    applyOverride(fresh, "description", override);
    expect(fresh.description).toBe("ours");
  });

  it("a changed upstream description fails the extraction, so the override is re-based", () => {
    const spec = JSON.parse(readFileSync(resolve(root, "spec/openapi.json"), "utf8")) as {
      components: { schemas: { DecisionView: { properties: { retryable: { description: string } } } } };
    };
    // The committed document carries every override already: it re-sanitizes to itself.
    expect(JSON.stringify(sanitizeDocument(spec))).toBe(JSON.stringify(spec));
    expect(Object.keys(OVERRIDES)).toContain("components/schemas/DecisionView/properties/retryable/description");
    spec.components.schemas.DecisionView.properties.retryable.description = "An upstream rewrite the override has not seen.";
    expect(() => sanitizeDocument(spec)).toThrow(/upstream description changed at components\/schemas\/DecisionView\/properties\/retryable\/description/);
  });
});

describe("the doc-path patterns", () => {
  const refused = (text: string): boolean => findUnpublishable({ description: text }).length > 0;

  it("refuse a repository doc path, in any case, with or without an extension", () => {
    for (const text of [
      "described in the guide (docs/api/example.md, section two)",
      "see docs/api/example",
      "see docs/api",
      "see docs/guide.md",
      "see docs/guide",
      "see Docs/api/x",
      "`docs/runbook/release.md`",
      "./docs/api/example",
      "be/docs/api/x.md",
      "repo/docs/guide.md",
      "src/docs/api/z",
      "/srv/x/docs/api/y.md",
      // A dotted directory is still a directory.
      "/srv/team.kb/docs/api/y.md",
      "release/v1.2/docs/guide.md",
      "packages/sdk.js/docs/guide.md",
      // An undotted or numeric host is never contract text.
      "http://localhost:3000/docs/api/x",
      "127.0.0.1:3000/docs/api/x",
    ]) {
      expect(refused(text), text).toBe(true);
    }
  });

  it("accept a public URL whose path starts with /docs/: a dotted host name, with or without a scheme", () => {
    for (const text of [
      "https://example.com/docs/api/example",
      "example.com/docs/guide.md",
      "see https://example.org/docs/api/x.md",
      "developer.anybio.io/docs/api/",
      "example.com:8443/docs/guide.md",
      "(https://example.com/docs/api/x)",
    ]) {
      expect(refused(text), text).toBe(false);
    }
  });
});

describe("the house-style pattern", () => {
  it("refuses \"rather than\" in a description", () => {
    expect(findUnpublishable({ description: "index it rather than re-trimming" })).toHaveLength(1);
    expect(findUnpublishable({ description: "index it rather\nthan re-trimming" })).toHaveLength(1);
    expect(findUnpublishable({ description: "index it instead of re-trimming" })).toEqual([]);
  });
});
