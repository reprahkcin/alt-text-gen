# alt-text-gen

Batch-generate **WCAG-oriented alt text** for every image in a folder tree using
a local [Ollama](https://ollama.com) vision model (default: **qwen2.5vl:7b**). The
model considers each image's **file name**, **parent folder names**, and a
**visual assessment** of the image itself, then writes a concise alt tag aimed at
WCAG 2.0 success criterion 1.1.1 (Non-text Content).

Zero npm dependencies — Node 18+ standard library only.

## Prerequisites

- [Ollama](https://ollama.com) running locally
- A vision model pulled:

  ```bash
  ollama pull qwen2.5vl:7b   # default — accurate on logos, screenshots, embedded text
  ollama pull moondream      # optional — tiny/fast, best for natural photos only
  ```

### Choosing a model

| Model | Size | Best for |
| --- | --- | --- |
| `qwen2.5vl:7b` (default) | ~6 GB | General use — reads embedded text, handles logos, UI, diagrams, and screenshots accurately. |
| `moondream` | ~1.7 GB | Photo-heavy batches where speed matters; weak on logos/screenshots/text and may emit junk. |

Pick a model per run with `--model`.

## Usage

```bash
node generate-alt-text.mjs <source-folder> [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--out <file>` | `alt-text.json` | Output JSON file |
| `--model <name>` | `qwen2.5vl:7b` | Ollama vision model |
| `--host <url>` | `http://127.0.0.1:11434` | Ollama base URL |
| `--max-chars <n>` | `125` | Soft cap on alt-text length (best practice, not a hard WCAG rule) |
| `--concurrency <n>` | `1` | Images processed at once |
| `--resume` | off | Skip images already present in the output file |
| `-h`, `--help` | | Show help |

### Example

```bash
node generate-alt-text.mjs ./images --concurrency 2 --resume
```

It walks `./images` (including all sub-folders), finds
`.png .jpg .jpeg .gif .webp .bmp .tif .tiff`, and writes results incrementally
to `alt-text.json` after each image — so an interrupted run loses nothing, and
`--resume` continues where it left off.

## Output

A JSON **array of rich objects**, one per image:

```json
[
  {
    "path": "products/widgets/blue-widget.png",
    "filename": "blue-widget.png",
    "parent_folders": ["products", "widgets"],
    "alt_text": "Blue plastic widget with a hex bolt at its base on a white background",
    "char_count": 71,
    "model": "qwen2.5vl:7b",
    "generated_at": "2026-06-19T17:00:00.000Z"
  }
]
```

Failed images are still recorded, with `"alt_text": null` and an `"error"` field,
so you can spot and re-run them.

## How it shapes the alt text

The prompt instructs the model to:

- write a single sentence, ≤ `--max-chars` characters;
- avoid filler openers like *"image of…"* / *"photo of…"* (also stripped in
  post-processing);
- convey content and **purpose**, not visual style;
- include meaningful embedded text when present;
- use the file/folder names only as context, not to parrot.

> **Note on WCAG:** WCAG 2.0 does not mandate a character limit. The ~125-char
> cap is a widely used best practice for screen-reader brevity. **Review the
> output** — a model can't know an image's *purpose in context* (decorative vs.
> informative vs. functional), which is what WCAG ultimately requires. Treat this
> as a strong first draft, not a final accessibility sign-off.

## License

MIT
