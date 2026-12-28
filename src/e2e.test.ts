import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadManifest } from "./loader.js";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("E2E: Clavain example manifest", () => {
  const exampleDir = join(__dirname, "..", "examples", "clavain");

  it("loads and validates the Clavain manifest", async () => {
    const rig = await loadManifest(exampleDir);
    assert.equal(rig.name, "clavain");
    assert.equal(rig.version, "0.6.8");
    assert.ok(rig.plugins?.required && rig.plugins.required.length > 0);
    assert.ok(rig.plugins?.conflicts && rig.plugins.conflicts.length > 0);
    assert.ok(rig.mcpServers && Object.keys(rig.mcpServers).length > 0);
    assert.ok(rig.tools && rig.tools.length > 0);
  });

  it("has the expected plugin groups", async () => {
    const rig = await loadManifest(exampleDir);
    assert.deepEqual(rig.plugins?.required?.map(plugin => plugin.source), [
      "context7@claude-plugins-official",
      "explanatory-output-style@claude-plugins-official",
    ]);
    assert.equal(rig.plugins?.conflicts?.length, 8);
    assert.deepEqual(rig.plugins?.recommended?.map(plugin => plugin.source), [
      "interdoc@interagency-marketplace",
      "interclode@interagency-marketplace",
      "auracoil@interagency-marketplace",
      "tool-time@interagency-marketplace",
      "agent-sdk-dev@claude-plugins-official",
      "plugin-dev@claude-plugins-official",
      "tldr-swinton@interagency-marketplace",
      "security-guidance@claude-plugins-official",
    ]);
  });

  it("has the expected MCP servers", async () => {
    const rig = await loadManifest(exampleDir);
    assert.deepEqual(Object.keys(rig.mcpServers ?? {}).sort(), ["context7", "qmd"]);
  });

  it("has platform configurations", async () => {
    const rig = await loadManifest(exampleDir);
    assert.ok(rig.platforms?.["claude-code"]);
    assert.ok(rig.platforms?.["codex"]);
  });

  it("has correct tool count", async () => {
    const rig = await loadManifest(exampleDir);
    assert.equal(rig.tools?.length, 4);
    assert.ok(rig.tools?.every((t) => t.optional));
  });

  it("has environment variables", async () => {
    const rig = await loadManifest(exampleDir);
    assert.equal(rig.environment?.DISPLAY, ":99");
    assert.ok(rig.environment?.CHROME_PATH);
  });

  it("has marketplace configurations", async () => {
    const rig = await loadManifest(exampleDir);
    const marketplaces =
      rig.platforms?.["claude-code"]?.marketplaces ?? [];
    assert.equal(marketplaces.length, 2);
    assert.ok(marketplaces.some((m) => m.name === "interagency-marketplace"));
    assert.ok(marketplaces.some((m) => m.name === "claude-plugins-official"));
  });
});
