import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../index.js", import.meta.url));
const sha = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
const run = (...args: string[]) => spawnSync(process.execPath, [cli, "skills", ...args]);
function ok(...args: string[]) {
  const r = run(...args);
  assert.equal(r.status, 0, r.stderr.toString());
  return r.stdout;
}
function refuses(reason: RegExp, ...args: string[]) {
  const r = run(...args);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.length, 0);
  assert.match(r.stderr.toString(), reason);
}

function fixture(t: import("node:test").TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "catalog-")));
  const source = join(dir, "source");
  const store = join(dir, "store");
  const lock = join(dir, "lock.json");
  const name = "example";
  const resource = "assets/data.bin";
  const file = join(source, name, resource);
  mkdirSync(join(source, name, "assets"), { recursive: true });
  mkdirSync(store, { mode: 0o700 });
  t.after(() => {
    function writable(folder: string) {
      chmodSync(folder, 0o700);
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.isDirectory()) writable(join(folder, entry.name));
      }
    }
    writable(store);
    rmSync(dir, { recursive: true, force: true });
  });
  function prepare(version: number) {
    const description = "Read the example";
    const text = "---\nname: example\ndescription: " + description + "\n---\n" + version;
    const data = Buffer.from([0, version, 255]);
    writeFileSync(join(source, name, "SKILL.md"), text);
    writeFileSync(file, data);
    const files = { "SKILL.md": sha(text), [resource]: sha(data) };
    const digest = sha(JSON.stringify(files).replaceAll('":"', '": "').replaceAll('","', '", "'));
    const skill = { name, description, aliases: [], dependencies: [], owner: "example", files, digest };
    const doc = { version: 1, revision: String(version), audience: "local", source: "fixture", skills: [skill] };
    writeFileSync(lock, JSON.stringify(doc));
    return { doc, data, text, id: sha(readFileSync(lock)) };
  }
  return { source, store, lock, name, file, resource, prepare };
}

test("pinned sessions retain instructions and binary resources across updates and rollback", t => {
  const { source, store, lock, name, resource, prepare } = fixture(t);
  const a = prepare(1);
  assert.equal(ok("build", lock, source, store).toString().trim(), a.id);
  const b = prepare(2);
  ok("build", lock, source, store);
  ok("build", lock, source, store);
  for (const release of [a, b, a]) {
    const args = [store, release.id];
    const entries = JSON.parse(ok("list", ...args).toString());
    assert.deepEqual(entries.map((e: {name: string}) => e.name), [name]);
    assert.equal(entries[0].files, undefined);
    assert.equal(ok("read", ...args, name).toString(), release.text);
    assert.deepEqual(ok("read", ...args, name, resource), release.data);
    const [record] = JSON.parse(ok("aleph", ...args).toString());
    assert.equal(record.sourceType, "shared-user");
    assert.equal(record.kind, "host-path");
    assert.equal(record.sourceRootPath, join(store, release.id, "skills", name));
    assert.equal(readFileSync(record.skillFilePath, "utf8"), release.text);
  }
});

test("rejects duplicate names, stale input, symlinks and unsafe paths before publishing", t => {
  const { source, store, lock, file, prepare } = fixture(t);
  const args = ["build", lock, source, store];
  const {doc} = prepare(1);
  doc.skills.push(doc.skills[0]);
  writeFileSync(lock, JSON.stringify(doc));
  refuses(/Duplicate skill name/, ...args);
  const bad = prepare(1).doc;
  bad.skills[0].name = "../outside";
  writeFileSync(lock, JSON.stringify(bad));
  refuses(/Invalid string|Invalid input/, ...args);
  prepare(1);
  writeFileSync(file, "changed");
  refuses(/Skill content mismatch/, ...args);
  rmSync(file);
  symlinkSync(lock, file);
  refuses(/Invalid file/, ...args);
  assert.deepEqual(readdirSync(store), []);
});

test("no fallback for missing, changed, or unlisted files", t => {
  const {source, store, lock, name, resource, prepare} = fixture(t);
  const {id} = prepare(1);
  ok("build", lock, source, store);
  refuses(/Unlisted skill or resource/, "read", store, id, name, "../SKILL.md");
  refuses(/Unlisted skill or resource/, "read", store, id, name, "missing");
  refuses(/Invalid string|Invalid input/, "list", store, "../bad");
  const asset = join(store, id, "skills", name, resource);
  chmodSync(asset, 0o600);
  writeFileSync(asset, "bad");
  chmodSync(asset, 0o400);
  refuses(/Skill content mismatch/, "read", store, id, name);
  refuses(/Skill content mismatch/, "build", lock, source, store);
});

test("resolve linked ancestors, but never follow a linked root or resource directory", t => {
  const { source, store, lock, prepare, name } = fixture(t);
  const { id } = prepare(1);
  const alias = join(store, "..", "alias");
  symlinkSync(join(store, ".."), alias);
  const via = join(alias, "store");
  ok("build", lock, join(alias, "source"), via);
  const [entry] = JSON.parse(ok("aleph", via, id).toString());
  assert.equal(entry.sourceRootPath, join(store, id, "skills", name));
  const linkedStore = join(alias, "linked-store");
  const linkedSource = join(alias, "linked-source");
  symlinkSync(store, linkedStore);
  symlinkSync(source, linkedSource);
  refuses(/Expected a real directory/, "list", linkedStore, id);
  refuses(/Expected a real directory/, "build", lock, linkedSource, store);
  const assets = join(source, name, "assets");
  rmSync(assets, { recursive: true });
  symlinkSync(join(store, id, "skills", name, "assets"), assets);
  refuses(/Expected a real directory/, "build", lock, source, store);
});

test("reject ambiguous resource spellings and flag-like segments", t => {
  const { source, store, lock, prepare } = fixture(t);
  for (const key of ["Assets/other.bin", "ASSETS/DATA.BIN", "-read"]) {
    const { doc } = prepare(1);
    Object.assign(doc.skills[0].files, { [key]: sha("extra") });
    writeFileSync(lock, JSON.stringify(doc));
    refuses(/Ambiguous resource path|Invalid resource path/, "build", lock, source, store);
  }
});
