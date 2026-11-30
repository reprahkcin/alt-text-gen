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
  numCtx: 8192, // ctx window; vision tokens can exceed Ollama's 4096 default
  timeoutMs: 300000, // per-image request timeout; a hung model aborts instead of freezing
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
  --num-ctx <n>         Model context window     (default: ${DEFAULTS.numCtx})
  --timeout <sec>       Per-image request timeout(default: ${DEFAULTS.timeoutMs / 1000})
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
      case "--num-ctx": opts.numCtx = Math.max(512, parseInt(argv[++i], 10) || DEFAULTS.numCtx); break;
      case "--timeout": opts.timeoutMs = Math.max(1, parseInt(argv[++i], 10) || DEFAULTS.timeoutMs / 1000) * 1000; break;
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

async function generateAlt({ host, model, prompt, base64, numCtx, timeoutMs }) {
  // Abort a stalled request instead of hanging forever (no streaming feedback).
  const ac = new AbortController();
  const timer = timeoutMs ? setTimeout(() => ac.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(`${host}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        prompt,
        images: [base64],
        stream: false,
        options: { temperature: 0.2, num_ctx: numCtx },
      }),
      signal: ac.signal,
    });
  } catch (err) {
    if (ac.signal.aborted) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Ollama ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  return (data.response || "").trim();
}

// Words that name "the image" itself — used to strip self-referential openers.
const MEDIA_NOUN = "(?:image|picture|photo(?:graph)?|graphic|illustration|screenshot|figure|diagram|view)";
// Verbs/connectors that follow the media noun: "shows", "depicting", "of", etc.
const MEDIA_VERB = "(?:of|showing|shows?|depict(?:s|ing)?|display(?:s|ing)?|feature(?:s|ing)?|presents?|capture[sd]?|contain(?:s|ing)?|portray(?:s|ing)?|that shows|which shows|appears? to (?:show|be)|is|are)";

// Clean up model output toward WCAG best practice.
function tidyAltText(raw, maxChars) {
  let t = raw.replace(/\s+/g, " ").trim();
  t = t.replace(/^["'`]+|["'`]+$/g, "").trim();
  // Strip conversational lead-ins ("Here is...", "Sure,...", "Alt text:").
  t = t.replace(/^(?:sure[,!.]?\s+|here(?:'s| is)\s+(?:the\s+)?(?:alt(?:\s|-)?text|description)[:,]?\s+|alt(?:\s|-)?text[:,]?\s+)/i, "").trim();
  // Strip leading list/enumeration markers the model sometimes emits ("1.", "2)").
  t = t.replace(/^\d+\s*[.)\-:]\s*/, "").trim();
  // Strip self-referential openers, e.g. "The image shows a close-up view of",
  // "This photo depicts", "An illustration of" — possibly stacked.
  for (let i = 0; i < 3; i++) {
    const next = t.replace(new RegExp(`^(?:the|this|that|an?)\\s+${MEDIA_NOUN}\\s+${MEDIA_VERB}\\s+`, "i"), "")
                  .replace(new RegExp(`^(?:an?\\s+)?${MEDIA_NOUN}\\s+(?:of|showing|depicting|that shows)\\s+`, "i"), "");
    if (next === t) break;
    t = next;
  }
  if (t) t = t.charAt(0).toUpperCase() + t.slice(1);
  // Soft length cap at a word boundary.
  if (t.length > maxChars) {
    const cut = t.slice(0, maxChars);
    const lastSpace = cut.lastIndexOf(" ");
    t = (lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.\-]+$/, "");
  }
  return t;
}

// Normalize for echo comparison: lowercase, alnum-only, single-spaced.
function normalizeWords(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Build a readable fallback from the file name (and nearest folder for context).
// e.g. "1 Ovary-10X.jpg" under "1 Ovary" -> "Ovary 10X".
function filenameAlt({ filename, parentFolders, maxChars }) {
  const stripIndex = (s) => humanize(s).replace(/^\d+\s+/, "").trim();
  let t = stripIndex(path.parse(filename).name);
  // If the name is too thin to be meaningful on its own, prepend the leaf folder.
  if (normalizeWords(t).split(" ").filter(Boolean).length < 2 && parentFolders.length) {
    const leaf = stripIndex(parentFolders[parentFolders.length - 1]);
    t = [leaf, t].filter(Boolean).join(" — ");
  }
  return tidyAltText(t, maxChars);
}

// Decide whether a model result is too poor to trust as real alt text.
// Such results get replaced by the file-name fallback.
function isLowQualityAlt(alt, { filename }) {
  if (!alt) return true;
  const a = alt.trim();
  if (a.length < 10) return true;                       // too terse to be useful
  if (/^[\[(]?\s*[\d.,\s]+\s*[\])]?$/.test(a)) return true; // bare numbers/coords, e.g. [0.14, 0.44]
  if (!/[a-z]{3}/i.test(a)) return true;                // no real words
  // Echoes the file name back instead of describing the image.
  if (normalizeWords(a) === normalizeWords(humanize(path.parse(filename).name))) return true;
  return false;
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
        // Vision inference can take ~1 min/image; announce before blocking so the
        // run never looks frozen.
        console.log(`${label}\n    … generating`);
        const altRaw = await generateAlt({
          host: opts.host, model: opts.model, prompt, base64: buf.toString("base64"),
          numCtx: opts.numCtx, timeoutMs: opts.timeoutMs,
        });
        const modelAlt = tidyAltText(altRaw, opts.maxChars);
        // Fall back to the file name when the model output is unusable.
        const lowQuality = isLowQualityAlt(modelAlt, { filename });
        const alt = lowQuality ? filenameAlt({ filename, parentFolders, maxChars: opts.maxChars }) : modelAlt;
        const altSource = lowQuality ? "filename" : "model";
        results.push({
          path: rel,
          filename,
          parent_folders: parentFolders,
          alt_text: alt,
          char_count: alt.length,
          alt_source: altSource,
          ...(lowQuality ? { model_alt_text: modelAlt } : {}),
          model: opts.model,
          generated_at: new Date().toISOString(),
        });
        processed++;
        console.log(`    → ${alt}${lowQuality ? `  [filename fallback; model said: ${JSON.stringify(modelAlt)}]` : ""}`);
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
        console.error(`    ✗ ${err.message}`);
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
