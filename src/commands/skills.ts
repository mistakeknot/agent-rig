import { createHash } from "node:crypto";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { z } from "zod";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().regex(/^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
const manifest = z.strictObject({
  version: z.literal(1),
  audience: z.string().min(1),
  source: z.string().min(1),
  revision: z.string().min(1),
  skills: z.array(z.strictObject({
    name, description: z.string().min(1).max(1024), owner: z.string().min(1),
    aliases: z.tuple([]), dependencies: z.array(z.string()), digest: hash,
    files: z.record(z.string(), hash),
  })).min(1),
});
type Catalog = z.infer<typeof manifest>;
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

// Version 1 hashes sorted ASCII resource keys with ", " and ": " separators.
function parse(raw: Buffer): Catalog {
  const doc = manifest.parse(JSON.parse(raw.toString("utf8"), (key, value) => {
    check(key !== "__proto__", "Unsupported catalog key");
    return value;
  }));
  const names = new Set<string>();
  for (const skill of doc.skills) {
    check(!names.has(skill.name), "Duplicate skill name");
    names.add(skill.name);
    const paths = Object.keys(skill.files).sort();
    check(paths.includes("SKILL.md") && paths.length <= 1000, "Invalid file list");
    const spellings = new Map<string, string>();
    for (const key of paths) {
      const parts = key.split("/");
      check(parts.length <= 25 && parts.every(p => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(p)),
        "Invalid resource path");
      // Check directory spellings as well as final filenames.
      for (let i = 1; i <= parts.length; i++) {
        const path = parts.slice(0, i).join("/");
        const folded = path.toLowerCase();
        check(!spellings.has(folded) || spellings.get(folded) === path, "Ambiguous resource path");
        spellings.set(folded, path);
      }
    }
    const map = paths.map(k => JSON.stringify(k) + ": " + JSON.stringify(skill.files[k]));
    check(sha("{" + map.join(", ") + "}") === skill.digest, "Invalid skill digest");
  }
  return doc;
}

// A platform may place its temporary directory beneath a symlink. Resolve
// ancestors once, while still rejecting a link at the supplied root itself.
function canonicalRoot(input: string): string {
  const path = resolve(input);
  check(lstatSync(path).isDirectory(), "Expected a real directory");
  return realpathSync(path);
}

function directory(path: string, mode?: number) {
  const st = lstatSync(path);
  check(st.isDirectory() && realpathSync(path) === path, "Expected a real directory");
  if (mode !== undefined) {
    check(st.uid === process.getuid?.() && (st.mode & 0o7777) === mode, "Unsafe directory permissions");
  }
}

function regular(path: string, pinned: boolean) {
  const st = lstatSync(path);
  check(st.isFile() && st.nlink === 1 && st.size <= 10 * 1024 * 1024, "Invalid file");
  if (pinned) {
    check(st.uid === process.getuid?.() && (st.mode & 0o7777) === 0o400, "Unsafe file permissions");
  }
  return readFileSync(path);
}

function exact(path: string, expected: Set<string>) {
  const found = readdirSync(path);
  check(found.length === expected.size && found.every(n => expected.has(n)), "Unexpected directory contents");
}

// Only a trusted local operator writes the store. No provider settings are changed here.
function collect(root: string, doc: Catalog, pinned: boolean) {
  const files = new Map<string, Buffer>();
  directory(root, pinned ? 0o500 : undefined);
  if (pinned) exact(root, new Set(doc.skills.map(s => s.name)));
  for (const skill of doc.skills) {
    let size = 0;
    const paths = Object.keys(skill.files);
    function visit(dir: string, prefix: string) {
      directory(dir, pinned ? 0o500 : undefined);
      const entries = new Set(paths.filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length).split("/")[0]));
      exact(dir, entries);
      for (const entry of entries) {
        const rel = prefix + entry;
        const path = join(dir, entry);
        if (!Object.hasOwn(skill.files, rel)) {
          visit(path, rel + "/");
          continue;
        }
        const bytes = regular(path, pinned);
        size += bytes.length;
        check(size <= 10 * 1024 * 1024 && sha(bytes) === skill.files[rel], "Skill content mismatch");
        files.set(skill.name + "/" + rel, bytes);
      }
    }
    visit(join(root, skill.name), "");
    check(paths.every(p => files.has(skill.name + "/" + p)), "Overlapping file paths");
    const lines = files.get(skill.name + "/SKILL.md")!.toString("utf8").split(/\r?\n/, 4);
    check(lines[0] === "---" && lines[1] === "name: " + skill.name &&
      lines[2] === "description: " + skill.description && lines[3] === "---",
      "Skill header does not match the catalog");
  }
  return files;
}

function load(store: string, id: string) {
  hash.parse(id);
  const base = canonicalRoot(store);
  directory(base, 0o700);
  const root = join(base, id);
  directory(root, 0o500);
  exact(root, new Set(["catalog.json", "skills"]));
  const raw = regular(join(root, "catalog.json"), true);
  check(sha(raw) === id, "Catalog does not match release ID");
  const doc = parse(raw);
  const skills = join(root, "skills");
  return { doc, skills, files: collect(skills, doc, true) };
}

// Keep the staging directory on the same filesystem. On failure clean up only
// our private temporary tree. Never repair or replace an existing release.
function finishTree(dir: string, discard: boolean) {
  if (discard) chmodSync(dir, 0o700);
  for (const child of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, child.name);
    if (child.isDirectory()) finishTree(path, discard);
    else if (discard) unlinkSync(path);
    else chmodSync(path, 0o400);
  }
  if (discard) rmdirSync(dir);
  else chmodSync(dir, 0o500);
}

function build(lock: string, source: string, store: string) {
  const base = canonicalRoot(store);
  directory(base, 0o700);
  const raw = regular(lock, false);
  const id = sha(raw);
  const files = collect(canonicalRoot(source), parse(raw), false);
  if (!readdirSync(base).includes(id)) {
    const tmp = mkdtempSync(join(base, ".building-"));
    try {
      writeFileSync(join(tmp, "catalog.json"), raw, { flag: "wx" });
      for (const [key, bytes] of files) {
        const path = join(tmp, "skills", key);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, bytes, { flag: "wx" });
      }
      finishTree(tmp, false);
      renameSync(tmp, join(base, id));
    } catch (error) {
      finishTree(tmp, true);
      throw error;
    }
  }
  load(base, id);
  console.log(id);
}

export function registerSkills(program: Command) {
  const cmd = program.command("skills").description("Build and read pinned local skill releases (POSIX)");
  cmd.command("build <lock> <source> <store>")
    .description("Verify a trusted v1 lock and source into an existing private (0700) store")
    .action(build);
  cmd.command("list <store> <id>").description("List skill metadata for one trusted release").action((store, id) => {
    const { doc } = load(store, id);
    console.log(JSON.stringify(doc.skills.map(({ files, ...entry }) => entry)));
  });
  cmd.command("read <store> <id> <name> [resource]").description("Read a verified file, default SKILL.md").action((store, id, skill, rel = "SKILL.md") => {
    name.parse(skill);
    const bytes = load(store, id).files.get(skill + "/" + rel);
    check(bytes, "Unlisted skill or resource");
    process.stdout.write(bytes);
  });
  cmd.command("aleph <store> <id>").description("Emit local host paths for an authorized Aleph session").action((store, id) => {
    const { doc, skills } = load(store, id);
    console.log(JSON.stringify(doc.skills.map(({ name, description }) => ({
      name, description, kind: "host-path", sourceType: "shared-user",
      sourceRootPath: join(skills, name), skillFilePath: join(skills, name, "SKILL.md"),
    }))));
  });
}
