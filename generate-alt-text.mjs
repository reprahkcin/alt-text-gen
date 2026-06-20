#!/usr/bin/env node
// Batch-generate WCAG-oriented alt text for every image in a folder tree,
// using a local Ollama vision model (default: qwen2.5vl:7b). Output is a JSON
// array of rich objects. No npm dependencies — Node 18+ stdlib only.

import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Config / CLI
// ---------------------------------------------------------------------------

const IMAGE_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff",
]);

const DEFAULTS = {
  out: "alt-text.json",
  model: "qwen2.5vl:7b",
  host: "http://127.0.0.1:11434",
  maxChars: 125, // WCAG-best-practice cap (not a hard spec requirement)
  concurrency: 1,
  resume: false,
};

function printUsage() {
  console.log(`
alt-text-gen — batch WCAG-oriented alt text via local Ollama vision model

Usage:
  node generate-alt-text.mjs <source-folder> [options]

Options:
  --out <file>          Output JSON file        (default: ${DEFAULTS.out})
  --model <name>        Ollama vision model      (default: ${DEFAULTS.model})
  --host <url>          Ollama base URL          (default: ${DEFAULTS.host})
  --max-chars <n>       Soft cap on alt length   (default: ${DEFAULTS.maxChars})
  --concurrency <n>     Images processed at once (default: ${DEFAULTS.concurrency})
  --resume              Skip images already present in the output file
  -h, --help            Show this help

Example:
  node generate-alt-text.mjs ./images --out alt.json --concurrency 2 --resume
`);
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS, source: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "-h": case "--help": opts.help = true; break;
      case "--out": opts.out = argv[++i]; break;
      case "--model": opts.model = argv[++i]; break;
      case "--host": opts.host = argv[++i]; break;
      case "--max-chars": opts.maxChars = parseInt(argv[++i], 10); break;
      case "--concurrency": opts.concurrency = Math.max(1, parseInt(argv[++i], 10) || 1); break;
      case "--resume": opts.resume = true; break;
      default:
        if (a.startsWith("-")) { console.error(`Unknown option: ${a}`); process.exit(2); }
        else if (opts.source === null) opts.source = a;
        else { console.error(`Unexpected argument: ${a}`); process.exit(2); }
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Filesystem
// ---------------------------------------------------------------------------

async function* walkImages(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkImages(full);
    } else if (entry.isFile() && IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) {
      yield full;
    }
  }
}

// Turn a filename / folder name into readable context words.
function humanize(token) {
  return token
    .replace(/[_\-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2") // camelCase -> camel Case
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Prompt + Ollama
// ---------------------------------------------------------------------------

function buildPrompt({ filename, parentFolders, maxChars }) {
  const nameContext = humanize(path.parse(filename).name);
  const folderContext = parentFolders.map(humanize).filter(Boolean).join(" > ");
  return [
    "You are an accessibility expert writing alt text that conforms to WCAG 2.0 (success criterion 1.1.1, Non-text Content).",
    "Describe the image so a screen-reader user gets the same essential information and purpose a sighted user would.",
    "",
    "Rules:",
    `- One sentence, at most ${maxChars} characters.`,
    '- Do NOT begin with "image of", "picture of", "photo of", "graphic of", or similar.',
    "- Convey content and purpose, not visual style. Be specific and factual; never guess at things you cannot see.",
    "- If the image contains readable text that carries meaning, include that text.",
    "- No trailing commentary, quotes, or markdown — return only the alt text.",
    "",
    "Context (use only if consistent with what you actually see; do not parrot it blindly):",
    `- File name: ${nameContext || "(none)"}`,
    `- Folder path: ${folderContext || "(none)"}`,
    "",
    "Alt text:",
  ].join("\n");
}

async function generateAlt({ host, model, prompt, base64, signal }) {
  const res = await fetch(`${host}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      prompt,
      images: [base64],
      stream: false,
      options: { temperature: 0.2 },
    }),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Ollama ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  return (data.response || "").trim();
}

// Clean up model output toward WCAG best practice.
function tidyAltText(raw, maxChars) {
  let t = raw.replace(/\s+/g, " ").trim();
  t = t.replace(/^["'`]+|["'`]+$/g, "").trim();
  // Strip filler openers the model sometimes still produces.
  t = t.replace(/^(an?\s+)?(image|picture|photo(graph)?|graphic|illustration|screenshot)\s+(of|showing|depicting|that shows)\s+/i, "");
  if (t) t = t.charAt(0).toUpperCase() + t.slice(1);
  // Soft length cap at a word boundary.
  if (t.length > maxChars) {
    const cut = t.slice(0, maxChars);
    const lastSpace = cut.lastIndexOf(" ");
    t = (lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.\-]+$/, "");
  }
  return t;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.source) { printUsage(); process.exit(opts.source ? 0 : 1); }

  const sourceRoot = path.resolve(opts.source);
  if (!existsSync(sourceRoot) || !(await stat(sourceRoot)).isDirectory()) {
    console.error(`Source folder not found or not a directory: ${sourceRoot}`);
    process.exit(1);
  }

  // Preflight: model present?
  try {
    const tagRes = await fetch(`${opts.host}/api/tags`);
    if (!tagRes.ok) throw new Error(`status ${tagRes.status}`);
    const tags = await tagRes.json();
    const have = (tags.models || []).map((m) => m.name);
    const baseMatch = have.some((n) => n === opts.model || n.split(":")[0] === opts.model.split(":")[0]);
    if (!baseMatch) {
      console.error(`Model "${opts.model}" not found in Ollama. Installed: ${have.join(", ") || "(none)"}`);
      console.error(`Pull it with:  ollama pull ${opts.model}`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`Cannot reach Ollama at ${opts.host} — is it running? (${err.message})`);
    process.exit(1);
  }

  // Gather images.
  const images = [];
  for await (const file of walkImages(sourceRoot)) images.push(file);
  images.sort();
  if (images.length === 0) {
    console.error(`No images found under ${sourceRoot}`);
    process.exit(1);
  }

  // Resume: load existing results, key by relative path.
  const outPath = path.resolve(opts.out);
  const results = [];
  const done = new Set();
  if (opts.resume && existsSync(outPath)) {
    try {
      const prior = JSON.parse(await readFile(outPath, "utf8"));
      if (Array.isArray(prior)) {
        for (const r of prior) {
          if (r && r.path) { results.push(r); done.add(r.path); }
        }
        console.log(`Resuming: ${done.size} image(s) already in ${opts.out}`);
      }
    } catch {
      console.warn(`Could not parse existing ${opts.out}; starting fresh.`);
    }
  }

  const todo = images.filter((f) => !done.has(path.relative(sourceRoot, f)));
  console.log(`Found ${images.length} image(s); ${todo.length} to process with "${opts.model}".\n`);

  // Process with bounded concurrency, writing after each completion.
  let processed = 0;
  let failed = 0;
  let nextIndex = 0;
  const total = todo.length;

  async function worker() {
    while (true) {
      const i = nextIndex++;
      if (i >= total) return;
      const file = todo[i];
      const rel = path.relative(sourceRoot, file);
      const parentFolders = path.dirname(rel).split(path.sep).filter((p) => p && p !== ".");
      const filename = path.basename(file);
      const label = `[${i + 1}/${total}] ${rel}`;
      try {
        const buf = await readFile(file);
        const prompt = buildPrompt({ filename, parentFolders, maxChars: opts.maxChars });
        const altRaw = await generateAlt({ host: opts.host, model: opts.model, prompt, base64: buf.toString("base64") });
        const alt = tidyAltText(altRaw, opts.maxChars);
        results.push({
          path: rel,
          filename,
          parent_folders: parentFolders,
          alt_text: alt,
          char_count: alt.length,
          model: opts.model,
          generated_at: new Date().toISOString(),
        });
        processed++;
        console.log(`${label}\n    → ${alt}`);
      } catch (err) {
        failed++;
        results.push({
          path: rel,
          filename,
          parent_folders: parentFolders,
          alt_text: null,
          error: err.message,
          model: opts.model,
          generated_at: new Date().toISOString(),
        });
        console.error(`${label}\n    ✗ ${err.message}`);
      }
      // Persist incrementally so a crash never loses completed work.
      results.sort((a, b) => a.path.localeCompare(b.path));
      await writeFile(outPath, JSON.stringify(results, null, 2) + "\n");
    }
  }

  const workers = Array.from({ length: Math.min(opts.concurrency, total) }, () => worker());
  await Promise.all(workers);

  console.log(`\nDone. ${processed} generated, ${failed} failed → ${outPath}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
