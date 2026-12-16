# 9-Image Generation

Snow App ships built-in **image generation & editing** (tool `imagegen-generate`)
with **multiple channels**, including **OpenAI**, **Google Gemini**, **NovelAI**
and local **ComfyUI**. Channels can be enabled at the
same time and are picked per request. Image generation uses its **own
configuration, independent from the conversation API**, and has **no built-in
default model** — you must configure at least one usable channel in
**Settings → API configuration → Image models**.

## 1. Where to Configure

| Entry                                                                      | Description                                                                |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Settings → API configuration → Image models (view id: `imagegen-settings`) | GUI: channel table with add/edit/delete                                    |
| App database `system_settings` table (code: `imagegen_settings`)           | Storage (same source as the UI)                                            |
| `imagegen` scope of `config-manage`                                        | AI agents can read/write the same settings through `config-manage` actions |

> **Exposed on demand**: when no channel is usable, `imagegen-generate`
> is hidden from the AI tool list. Enable at least one fully configured
> channel to make it available.

## 2. GUI Configuration (Multiple Channels)

Open **Settings → API configuration → Image models**: channels are managed as a **table** —
you can mix local and cloud channels and enable several at once.
Choose **Add channel** to get started:

| Field                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enabled                    | Enable the channel and configure a usable model. Cloud channels require an API key unless Custom request → Authentication is None. Local ComfyUI does not.                                                                                                                                                                                                                                                                            |
| Channel name               | Display name used in the list and by the agent. Leave blank to use the protocol name.                                                                                                                                                                                                                                                                                                                                                 |
| API Key                    | Cloud provider key (OpenAI `sk-...` / Gemini `AIza...`). Leave blank for local ComfyUI.                                                                                                                                                                                                                                                                                                                                               |
| Base URL                   | Endpoint; leave empty for the official default (OpenAI `https://api.openai.com/v1`, Gemini `https://generativelanguage.googleapis.com/v1beta`, NovelAI `https://image.novelai.net`). In Auto mode a bare OpenAI host gains `/v1` before `/images/generations` or `/images/edits`; existing paths are retained. NovelAI appends `/ai/generate-image`. Use Custom request → Full endpoint to supply an exact URL with query parameters. |
| Model                      | Required. For ComfyUI, the model ID selects a bound workflow, not a checkpoint file.                                                                                                                                                                                                                                                                                                                                                  |
| Default size               | **OpenAI**: linked ratio × tier presets (12 ratios × 1K/2K/4K recommended resolutions, or `auto`), or type any resolution directly; **Gemini**: two independent presets — aspect ratio + image size, stored combined as `16:9@2K`                                                                                                                                                                                                     |
| Aspect ratio               | Gemini: 10 standard ratios (`1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9`), plus `1:4`, `1:8`, `4:1`, `8:1` (**14 total**) on `gemini-nano-banana-3` / `2.1` / `3.1-flash-image`                                                                                                                                                                                                                            |
| Image size                 | Gemini: `512px` / `1K` / `2K` / `4K` / `8K` (**case-sensitive**); **`8K` is supported by `gemini-nano-banana-3` only** while all other Gemini models max out at `4K`; options **adapt to the selected model** (see the model table below)                                                                                                                                                                                             |
| Default quality            | **OpenAI channels only**: `low` / `medium` / `high` / `auto`; hidden for Gemini channels (Gemini only accepts `low`/`medium`/`high` — the panel's `auto` default would be ignored)                                                                                                                                                                                                                                                    |
| Output format              | **OpenAI channels only**: `png` / `jpeg` / `webp` / `svg` / `gif`; SVG requires a single image, and SVG/GIF are text-to-image only with no streaming preview; ignored for Gemini                                                                                                                                                                                                                                                      |
| Max concurrent generations | Global setting (1–8, default 4): when the agent requests several images at once, at most this many are generated **in parallel**; the rest queue up and a new one starts as soon as one finishes. Lower it if your provider rate-limits image requests                                                                                                                                                                                |
| Gemini web search          | Grounds generation with live Google Search results                                                                                                                                                                                                                                                                                                                                                                                    |
| Streaming / Non-streaming  | Pick the default mode under Advanced: **Streaming** shows intermediate previews while generating; **Non-streaming** shows images once generation finishes; overridable via the `stream` tool parameter                                                                                                                                                                                                                                |

GPT Image 2.6 models can each set a default complexity (empty uses the upstream default `high`) and model output format. An empty model format uses the channel format; tool arguments override these defaults. SVG and GIF are text-to-image only, SVG requires a single image, and neither supports streaming preview.

GIF uses `frameCount` (2–16, default 9) and `frameDurationMs` (20–2000, default 200) to control animation. `size` describes one frame; Snow App computes the total frame-sheet pixels for the selected frame count and proportionally shrinks an explicit size to the nearest multiple of 16 when it exceeds 8,294,400 pixels or a 3840-pixel edge. Pass `size: "auto"` to let the upstream choose the frame size.

**OpenAI / Gemini model dropdown**: focusing the model input pulls the model list from the
channel's Base URL and filters image models (OpenAI matches `gpt-image`/`dall-e`,
Gemini matches `-image`/`imagen`); you can also type a model manually.
Selecting a model shows its **capability tags**:

| Tag                 | Meaning                                          |
| ------------------- | ------------------------------------------------ |
| 4K / 2K / 1K only   | Maximum output resolution                        |
| Streaming           | Supports incremental previews during generation  |
| Image-to-image      | Supports reference-image editing                 |
| Fidelity            | Supports edit fidelity control (`inputFidelity`) |
| Thinking            | Supports pre-render reasoning (`thinkingLevel`)  |
| Image search        | Supports Google Image Search grounding           |
| Interleaved         | Supports interleaved text & image output         |
| Up to 3 images      | Max 3 images per request                         |
| Text-to-image only  | No reference-image editing                       |
| Fast                | Speed-first generation                           |
| Legacy / Deprecated | Old models; Imagen shuts down 2026-08-17         |

**Fill from model ID**: the button next to the model ID overwrites this model's
`default size / quality / thinking strength / supported aspect ratios /
resolutions / thinking levels` from the built-in capability library. Model IDs
not in the library get a hint to fill the fields manually. Changing the model ID
also applies the library silently — but only while those fields are still empty
or equal to the previous model's values (hand-edited values are never overwritten).

> **Empty = no restriction**: an empty aspect ratios / resolutions / thinking
> field means _not declared_ — the backend skips that check and lets any valid
> value through. Once you type something, it is matched as an exact token
> whitelist and out-of-range values are silently dropped (the parameter is not sent).
>
> That is why models with an **open size space** such as `gpt-image-2` /
> `gpt-image-2.5` (incl. sunburst / flare) deliberately keep these fields empty:
> they accept any ratio and resolution (side ≤3840px, multiples of 16, aspect
> 1:3–3:1, total pixels 655360–8294400), so an exhaustive whitelist would
> wrongly block valid sizes. Before sending, the backend explicitly validates a
> custom `WIDTHxHEIGHT` against those constraints and raises an error when
> out of range instead of silently dropping it. After filling, the hint below
> the field states this — it is expected behaviour.

## 3. Supported Models

### OpenAI channel (GPT-Image-2 / 2.5 / 2.6 comparison)

| Model                                  | Quality tiers                               | Open size     | Image-to-image / Transparent | GIF animation         | SVG vector | `complexity` / `markup` | Positioning                                                                                                                                     |
| -------------------------------------- | ------------------------------------------- | ------------- | ---------------------------- | --------------------- | ---------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `gpt-image-2.6` (`flare` / `sunburst`) | `low` / `medium` / `high` / `xhigh` / `max` | Yes (≤3840px) | Yes (PNG/WebP alpha)         | **Yes** (2–16 frames) | **Yes**    | **Yes**                 | **Latest flagship**: native animated GIF, SVG vector output, decoupled `complexity` planning, and `markup` overlay editing; sync endpoints only |
| `gpt-image-2.5` (`flare` / `sunburst`) | `low` / `medium` / `high` / `xhigh` / `max` | Yes (≤3840px) | Yes (PNG/WebP alpha)         | No                    | No         | No                      | High-efficiency & precision variants: `flare` (~50% faster), `sunburst` (stricter typography/layout); supports transparency & async Batch API   |
| `gpt-image-2`                          | `low` / `medium` / `high`                   | Yes (≤3840px) | Yes (PNG/WebP alpha)         | No                    | No         | No                      | Base 2nd-gen model with open 16px-multiple dimensions, transparent background, and reference-image editing                                      |
| `dall-e-3`                             | `standard` / `hd`                           | 3 fixed sizes | **No**                       | No                    | No         | No                      | **Text-to-image only**; no reference images or transparency, and **exactly 1 image per request** (`n>1` is clamped to 1)                        |

> **2.5 vs 2.6 key differences**:
>
> - **Output formats**: `2.5` is raster-only (`png` / `jpeg` / `webp`); `2.6` adds native **animated GIF** (`frameCount` 2–16, `frameDurationMs` 20–2000) and **SVG** (both text-to-image only, no streaming preview).
> - **Decoupled planning vs rendering**: `2.6` separates `complexity` (`low`/`medium`/`high`, default `high`, pre-generation reasoning) from `quality` (`low`–`max`, pixel fidelity).
> - **Markup-guided editing (`markup`)**: `2.6` formalizes passing an annotation overlay layer as the first reference image to direct spatial edits (mutually exclusive with `mask`).
> - **Sub-variants**: `flare` prioritizes speed for everyday assets; `sunburst` prioritizes strict spatial consistency and typography.

### Gemini channel (Nano Banana family)

| Model                         | Image sizes                | Reference images | Output format        | Notes                                                                                                                                               |
| ----------------------------- | -------------------------- | ---------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gemini-nano-banana-3`        | `1K`, `2K`, `4K`, **`8K`** | Up to 14         | PNG / JPEG / **SVG** | **Only Gemini model supporting `8K` upsampling** and layered SVG; 14 aspect ratios, `thinkingLevel` (`minimal`/`medium`/`high`), Web + Image search |
| `gemini-nano-banana-2.1`      | `1K`, `2K`, `4K`           | Up to 14         | PNG / JPEG           | Nano Banana 2.1 (recommended default): up to `4K`, 14 ratios, thinking (default `medium`), Web + Image search                                       |
| `gemini-3.1-flash-image`      | `512px`, `1K`, `2K`, `4K`  | Up to 14         | PNG / JPEG           | Nano Banana 2: up to `4K`, streaming, image-to-image, thinking (`minimal`/`high`), Web + Image search                                               |
| `gemini-3.1-flash-lite-image` | `1K` only                  | —                | PNG / JPEG           | Nano Banana 2 Lite: fastest/cheapest                                                                                                                |
| `gemini-3-pro-image`          | `1K`, `2K`, `4K`           | Up to 14         | PNG / JPEG           | Nano Banana Pro: professional assets, up to `4K`, interleaved text                                                                                  |
| `gemini-2.5-flash-image`      | ~`1K`                      | Up to 3          | PNG                  | Legacy: low latency, high volume                                                                                                                    |

> **8K scope**: **only `gemini-nano-banana-3` supports `8K`** (e.g. `16:9@8K`); all other Gemini models (`2.1`, `3.1 Flash`, `3 Pro`) cap at `4K`.
>
> **Image size follows the model**: the “Image size” dropdown of the Gemini channel automatically filters available options based on the selected model and shows “Current model supports: …”.
>
> **Automatic model-capability validation (400 protection)**: before sending a request, the server intercepts unsupported combinations locally — `dall-e-3` and `imagen-*` reject reference images; `gpt-image-2` / `2.5` reject `outputFormat="gif"`; `dall-e-3`'s `n` is clamped to 1.
>
> **Imagen deprecated**: `imagen-*` models are shut down on **2026-08-17** — migrate to the Nano Banana family above.

### xAI Grok Imagine channel (OpenAI-compatible)

| Model                                                   | Resolutions | Reference images | Batch `n` | Notes                                                                                                                            |
| ------------------------------------------------------- | ----------- | ---------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `grok-imagine-image-2.0` / `grok-imagine-image-quality` | `1K` / `2K` | Up to 5          | 1–10      | OpenAI-compatible endpoint (`https://api.x.ai/v1`); uses `aspect_ratio` + `resolution`, JSON `image.url` edits, no SSE streaming |

### Cross-Platform Capability Matrix

| Platform / Protocol | Representative Models                  | Max Resolution       | Max Ref Images | Transparent (PNG/WebP) | Inpaint `mask` | `markup` | Animation / Vector | Search / Thinking               |
| ------------------- | -------------------------------------- | -------------------- | -------------- | ---------------------- | -------------- | -------- | ------------------ | ------------------------------- |
| **OpenAI 2.6**      | `gpt-image-2.6` (`flare` / `sunburst`) | 4K (3840px open)     | 14             | **Yes**                | Yes            | **Yes**  | **GIF + SVG**      | `complexity`                    |
| **OpenAI 2.5 / 2**  | `gpt-image-2.5` / `gpt-image-2`        | 4K (3840px open)     | 14             | **Yes**                | Yes            | No       | No                 | No                              |
| **OpenAI DALL·E 3** | `dall-e-3`                             | 1792×1024            | **0**          | No                     | No             | No       | No                 | No                              |
| **Google Gemini**   | `gemini-nano-banana-3` / `2.1` / `3.1` | **8K** (3 only) / 4K | 14             | No                     | No             | No       | **SVG** (3 only)   | Google Search + `thinkingLevel` |
| **xAI Grok**        | `grok-imagine-image-2.0`               | 2K                   | 5              | No                     | No             | No       | No                 | No                              |
| **NovelAI**         | `nai-diffusion-5-full` / `4-5`         | Custom 64px mult.    | 1              | No                     | Yes (`infill`) | No       | No                 | Negative prompt `uc`            |

### RightPanel Image Viewer & Editor (Capability-Gated)

Clicking **Edit** (or **View in panel** when AI editing is unavailable) on a generated image opens the image viewer/editor inside Snow App's existing `RightPanel`:

- **Model-capability gating**: Combines the active chat model (`responses` `imageGeneration` or direct image model) and enabled Image API reference-capable models (`supportsReference`); when unavailable, basic zoom/download/copy preview remains enabled while AI editing tools are disabled with a clear hint.
- **Editing toolbar**: **Annotate** (freehand brush), **Add comment** (numbered pins), **Remove background** (`background="transparent"` + `outputFormat="png"`), **Erase** (exports an alpha-channel `mask.png` for `mask`-capable APIs), and **Resize** (shows `8K` only when an 8K-capable model is configured).
- **Fullscreen inline composer**: In fullscreen mode, an inline `Describe changes` bar below the toolbar sends the edited image/mask and instructions directly to the conversation.

### OpenAI recommended resolutions (gpt-image family)

The settings panel provides **12 ratios × 1K/2K/4K** linked presets, all
provider-recommended values (max side ≤ 3840px, multiples of 16px, long/short
ratio ≤ 3:1):

| Ratio  | 1K        | 2K        | 4K        |
| ------ | --------- | --------- | --------- |
| `1:1`  | 1248×1248 | 2048×2048 | 2880×2880 |
| `5:4`  | 1440×1152 | 2240×1792 | 3200×2560 |
| `4:3`  | 1472×1104 | 2304×1728 | 3264×2448 |
| `3:2`  | 1536×1024 | 2496×1664 | 3504×2336 |
| `16:9` | 1792×1008 | 2560×1440 | 3840×2160 |
| `2:1`  | 1792×896  | 2880×1440 | 3840×1920 |
| `21:9` | 1904×816  | 3024×1296 | 3696×1584 |
| `4:5`  | 1152×1440 | 1792×2240 | 2560×3200 |
| `3:4`  | 1104×1472 | 1728×2304 | 2448×3264 |
| `2:3`  | 1024×1536 | 1664×2496 | 2336×3504 |
| `1:2`  | 896×1792  | 1440×2880 | 1920×3840 |
| `9:16` | 1008×1792 | 1440×2560 | 2160×3840 |

You can also choose `auto` (decided by the model) or type a custom resolution.

### NovelAI channel (native image API)

| Model                                                                | Notes                     |
| -------------------------------------------------------------------- | ------------------------- |
| `nai-diffusion-5-full` / `nai-diffusion-5-curated`                   | NAI Diffusion V5 (latest) |
| `nai-diffusion-4-5-full` / `nai-diffusion-4-5-curated`               | NAI Diffusion V4.5        |
| `nai-diffusion-4-full` / `nai-diffusion-3` / `nai-diffusion-furry-3` | Legacy                    |

- **Protocol**: NovelAI native image API (`POST https://image.novelai.net/ai/generate-image`),
  completely different from OpenAI / Gemini — pick **`novelai`** as the channel provider;
- **Auth**: `Authorization: Bearer <persistent token>` (Persistent Token, generated in your
  NovelAI account settings); Base URL defaults to `https://image.novelai.net` (**no `/v1` segment**);
- **Size**: `WIDTHxHEIGHT` (e.g. `832x1216` portrait, `1216x832` landscape, `1024x1024` square);
  omitted → upstream default;
- **Image-to-image**: pass a **single** base image via `images` → `img2img`; add `mask` → `infill`
  inpainting; multiple reference images are rejected locally with an explicit error
  (NAI accepts one base image only);
- **Negative prompt**: `negativePrompt` maps to the API's `uc` field;
- **Output**: always PNG; no `outputFormat` / `quality` / `background` / streaming preview /
  transparency; `seed` is supported; `n` still fans out to parallel sub-requests for multiple images.

### Local ComfyUI workflow presets

A channel connects to one ComfyUI server. An **app** is a model entry in that channel. Its `model` is a route, not a checkpoint filename. A **preset** defines the operation, input mappings, permissions, defaults and revision for an app. Several presets can use the same workflow. This integration supports image inputs and outputs, not video.

#### Create and manage apps

1. Start ComfyUI locally. In **Settings → API configuration → Image models → ComfyUI apps**, choose a channel or click **+ ComfyUI** if none exists. The default address is `http://127.0.0.1:8188`; no `/v1` or API key is needed.
2. Choose **Manage → Create app from workflow**. Select an API-format copy from the local library or import and convert a canvas workflow. If the list is empty, check the connection and refresh the list. The app binds to the copy. Reimport after editing the canvas.
3. In **Workflow app**, name the preset and check the operation. Select final image outputs to limit input candidates to their upstream branches, or leave it empty for a preset to select verified non-preview outputs (previews only if there are no other outputs). Review the execution plan and active node count. Review the roles and permissions below. The live preview does not execute the workflow. Click **Apply to channel draft**, then **save the channel**. Enable both the channel and the model entry.
4. The list shows routes, operations, revisions and the default app. Create or edit a preset for an existing binding. **Duplicate preset** creates a separate ID and route starting at `r1`; changing the execution definition increments its revision. Reapplying unchanged settings or renaming the display label does not. Routes and internal IDs must be unique within a channel. **Remove app** removes the model entry, not the workflow file. You cannot remove the last entry.

#### Choose an operation and map inputs

| Operation                            | Prompt   | Reference images                   |
| ------------------------------------ | -------- | ---------------------------------- |
| Text to image `t2i`                  | Required | No image inputs on active branches |
| Image to image `i2i`, Edit `edit`    | Required | Supply in role order               |
| Upscale `upscale`, Process `process` | Optional | Supply at least one, in role order |

Use `process` for image workflows that need no text instruction, such as a bound background removal workflow. To omit `prompt` in a tool call, explicitly select a registered `provider` (not `auto`) and `model` and supply images in every group.

- **Reference images:** Confirm every active image input. Map consecutive slots `image`, `image2`, … to distinct inputs and assign Base, Mask, Control or Reference roles. Each `images` group must fill exactly those slots in order. A mask occupies a slot, not the top-level `mask` field. Template images never fill missing slots.
- **Standard roles:** Check the automatic mappings for the main prompt, negative prompt, seed, width, height, `steps` and `cfg`. For multiple sampling stages, select the primary stage and give other stages unique aliases such as `refineSteps`. Custom inputs can have a label, group, widget, positive step and default. Bind a standard role to several compatible targets or use the object and array editor for structured defaults. Integers that cannot be saved losslessly are rejected.
- **Permissions:** Mapping an input identifies its target, not who may write it. Hiding affects display only. **Workbench editing** (`workbenchEditable`) and **AI writes** (`agentWritable`) are independent. For example, let a local user adjust refinement steps while locking that input for the AI in `agentControls`. `basic` and `advanced` allow writes; `locked` rejects explicit AI writes. Sampler and scheduler stay locked until individually authorized for this preset in `agentControls`. Duplicates require a new grant. Defaults must also pass permission, type and range checks.

#### Use an app in the workbench or chat

In the right-hand drawing workbench, select a **Drawing app** by operation, name and revision. The current contract determines which controls are editable. Size requires both dimensions to be writable; the layout editor requires a declared MOSS layout. Clearing a custom override restores the preset default or, if absent, the workflow value. Add references in order and review the inputs before generating.

**Image reference syntax** is set by the preset’s `imageSyntax`. When references are enabled and the prompt is editable, type `@` in the workbench to pick an image. The placeholder `{{Image 1}}` refers to the first image: `angle` sends `<image1>`, `bracket` sends `[Image 1]`, and `none` (the default for an unspecified preset syntax) passes the image without a marker. Out-of-range references block submission. Detecting a Qwen encoder only suggests angle brackets; choose the syntax your workflow expects. Text markers never replace image inputs.

In chat, ask the AI to list local processing apps and check which images your chosen app needs. The read-only `comfyui-profiles` tool lists enabled, bound local apps with `{}`. Supply `server` (channel ID) and `model` (route) to read the input contract. For `imagegen-generate`, use `server` as `provider`, keep `model` and submit only inputs allowed by `agentWritable`. Discovery respects generation permissions and explicit disables. It does not require enabling the full ComfyUI operations toolset.

**`MOSSLayoutBoard` layouts:** Pass `params.layout` only if the preset allows writes to `layout`. To avoid losing boxes when the node reads the layout:

- Provide `1..16` boxes in `items`. Every item needs a non-empty `caption` describing its contents. A text box (`label=text`) also needs non-empty `text` containing the exact wording to display. It cannot replace `caption`. Whitespace alone counts as empty.
- Use `items[].box=[x1,y1,x2,y2]` for the top-left and bottom-right corners in integer pixels within the canvas: `0 <= x1 < x2 <= width` and `0 <= y1 < y2 <= height`. After scaling, both width and height must be at least 8 pixels. Do not mix in `bbox`, `bbox_coord_space` or `bbox_format`.
- If shrinking the canvas leaves boxes out of bounds, adjust the boxes or canvas size first. Explicitly set the top-level `allowLayoutOverflow: true` only if you accept possible cropping or recomposition. It permits overflow only and does not relax the layout structure requirements.

#### Update presets and rerun

Reopen the preset after changing bindings or advanced settings. If the workflow hash changes, click **Reload**, check inputs, image roles and final outputs, fix stale mappings and select **I reviewed the mappings and accept this version**. Apply again, save the channel and refresh the workbench. Refreshing alone does not approve a new version.

- **Check original version and rerun:** Reruns and variants from chat cards or galleries check the recorded workflow fingerprint `workflowHash`, preset revision `profileRevision` and execution fingerprint `executionHash` (including mappings, policies and defaults). A mismatch stops execution without switching versions. Incomplete older records cannot be fully verified.
- **Rerun with latest version:** Confirmation removes only those version checks. The original channel, model route and any recorded preset ID still apply. If the original channel and model cannot be verified, start a new request. The current preset must still be valid. Neither mode restores an old workflow.

Image roles keep their slot numbers when a preceding image is removed. Replace missing inputs before generating. Custom loaders require a declared image upload control, a standard image output and an explicit role.

Each deliberate rerun creates a new attempt; retransmitting the same attempt does not resubmit it. Gallery variants skip failed calls and workflows without a writable seed. If the failed route cannot be verified, select an app and start a new request. Stage values are shown separately when they differ. Only failed downloads are automatically retried once, not the workflow. Saved images survive partial failures. Stopping the wait does not guarantee upstream cancellation or reversal of charges.

#### Restore a draft from workbench history

**View original run** shows the versions and inputs from the local snapshot, read-only, even after switching presets. For **Restore to workbench**, first select the original local channel, model and preset revision, refresh the contract and wait for generation or optimization to finish. Restoration checks the workflow hash, revision, available preset ID, image slots, files and form compatibility. The workbench locks the restored draft to its saved execution conditions and verifies them again before submission. To use changed defaults or settings, explicitly unlock the draft and review it first. Snapshots without an execution hash are view-only. Omitted seed and size stay blank so each stage keeps its template seed and the model default size still applies when configured. A failed check or an edit made while loading leaves the draft untouched.

If an explicit input cannot be represented in the current form (for example, an Agent-only override), restoration stops without replacing the draft. You can still view the original run. Only editable form values are restored: prompt, negative prompt, seed, size, scalar inputs, layout and ordered references. **Restoring neither runs the workflow nor rolls back settings.** Review the draft and generate manually. Even with matching seeds and hashes, model files, nodes or runtime conditions may differ. **Identical pixels are not guaranteed.**

If the original workflow has changed, choose **Export original workflow copy** in history, confirm and select a new `.api.json` file. This exports only the saved graph, not models, node packages or reference image files. It may contain prompts or local filenames. Review it before binding it separately in settings. Export never overwrites an existing file or runs the workflow.

**Local snapshot retention:**

- Only ComfyUI results successfully added to the library with an explicit preset (`taskContract.profile`) are eligible. A workflow binding alone, older history or manually imported images do not provide recoverable inputs. The updated library shows “Image only · no snapshot” instead of restore actions for unlinked records. Linked snapshots are still validated on read.
- The local database stores the workflow template, versions, request inputs and reference image copies. The viewer omits the raw graph. Each snapshot body is limited to **8 MiB**. References are limited to 14 per group, 20 MiB per decoded image and 64 MiB per batch. Bodies and content-deduplicated reference images share a **512 MiB** limit, separate from library capacity. Deleting the last linked result removes its snapshot and any assets no longer referenced.
- Suspected credentials or other detected sensitive content (including plaintext image metadata), exceeded limits or validation errors prevent the entire new snapshot batch from being saved. Older snapshots are not evicted. Library images remain, but missing snapshots cannot be viewed or restored. Keep secrets out of workflows and prompts.

## 4. Using It in Chat

Once configured, just ask in the conversation; the AI calls `imagegen-generate`
automatically:

- **Text-to-image**: describe the picture, e.g. “draw a shiba inu wearing an
  astronaut helmet, cyberpunk city background”;
- **Image-to-image / edit**: **attach a reference image** in the chat, then give
  an edit instruction, e.g. “replace the background with Tokyo at night”,
  “make it photorealistic”. Whether or not the main model supports vision, the
  **original image is always passed to the generation service** as a reference,
  so the request is a true image-to-image edit (OpenAI `/images/edits` /
  Gemini `inlineData`):

  - **Main model supports vision**: the image is sent as a multimodal block;
    the AI fills the `images` parameter from the image data;
  - **Main model does NOT support vision** (images are first textified by a
    separate vision model): the textified message includes a
    `[Reference image #N for imagegen-generate: {"path": "...", "mimeType":
"..."}]` reference block per image — just a relative path under the
    upload/ directory (a few dozen bytes, no context bloat). The AI copies
    the reference into the `images` parameter and the server **reads the
    original file itself**, so it never falls back to text-to-image from the
    description alone.
    The “N reference image(s)” area on the generation card shows the reference
    thumbnails: inline base64 renders directly; `path` references are read from
    disk by the main process and also render as **real thumbnails** (a brief
    placeholder icon while loading, or permanently if the file is missing — the
    image-to-image call itself is unaffected);

  **What the AI actually receives** (full content injected into the textified
  message when the main model does not support vision):

  ```text
  [The user attached 2 reference image(s). When the user asks to generate or
  edit an image based on them, call the imagegen-generate tool and pass the
  corresponding JSON object(s) below in its "images" parameter (image-to-image)
  — do NOT generate from the text description alone.]
  [Image #1]
  [Image description: <text description produced by the vision model>]
  [Reference image #1 for imagegen-generate: {"path":"upload/2026-08-05/a1b2c3.png","mimeType":"image/png"}]
  [Image #2]
  [Image description: <text description produced by the vision model>]
  [Reference image #2 for imagegen-generate: {"path":"upload/2026-08-05/d4e5f6.jpg","mimeType":"image/jpeg"}]
  ```

  Details: the guidance line (“do NOT generate from the description alone”) is
  injected **once per message that has images**; reference block numbers match
  the `[Image #N]` placeholders one-to-one; only **user messages** get the
  blocks (tool-result screenshots do not); the rare non-persisted inline images
  fall back to `{"data":"<base64>","mimeType":"..."}`; reference blocks in
  historical messages are kept, so later turns can still reference previously
  uploaded images (e.g. “turn the image from earlier into anime style”);

- **Multiple images (parallel calls)**: One ComfyUI workflow can produce multiple outputs. To generate
  several images (e.g. a set with different styles or themes), the AI fires
  **multiple parallel calls** — one call per independent request, each with its own single
  `prompt` (and its own `images` group when editing). Parallel generation is
  only done through multiple separate calls; several prompts are never
  packed into one call (the `n` / `prompts` / `requestImages` parameters are
  kept for backward compatibility only). Parallel calls run concurrently,
  bounded by **Max concurrent generations** in the settings (1–8, default
  4); the rest queue up and a new one starts as soon as one finishes, and
  each card shows its own progress in real time;
- **In-chat display**: two or more consecutive `imagegen-generate` calls are combined into `ImageGenGallery`. Two to four images use the image count as the column count, five to six use three columns, and seven to eight use four. Narrow containers automatically reduce the layout to three, two, or one column. Each cell uses contain sizing to show the complete image without distortion; galleries do not apply special full-row layouts to wide or tall images. Multiple images have index badges; click one to open the lightbox and download it; when a generation channel is available, the system prompt also receives a `## Image Generation` section telling the AI that one call produces one image, multiple images MUST come from parallel calls, and parallel results are merged into the gallery (see "Tool-domain system-prompt injection" in [Agent Runtime and Tool Orchestration](../4-architecture-and-development/4-agent-runtime-and-tool-orchestration.md));
- **Upstream returns only links**: some relays return `data[].url` (e.g. S3
  pre-signed links) instead of image data. The tool now **downloads and
  persists** such images into the image library (disk + index), so the
  gallery shows them like any other result and expired links don't matter.
  If a download fails, the card degrades to a "failed to load remote image"
  placeholder that opens the original URL on click, and the "Remote image
  links" list stays below as a fallback;
- **Streaming / Non-streaming**: in streaming mode, intermediate previews
  appear in real time while generating; in non-streaming mode, images are shown
  once generation finishes. The default mode is set in the channel's
  **Advanced** options (a streaming/non-streaming picker); the `stream` tool
  parameter overrides it per request;
- **Channel selection**: you can request a configured channel and model
  explicitly, e.g. “use Gemini”.

### Asynchronous Tasks, Per-image Display and Batch Notifications

A `pending` receipt from `mode="async"` acknowledges admission only. The AI may end its current turn immediately without waiting for generation. Each terminal image updates its original gallery slot; after every member completes, fails or is cancelled, one batch summary is scheduled. There is no first-image delay window.

Task terminals are persisted independently. Conversation switching, history reload and lost invocation callbacks can recover from task snapshots. Legacy pending records without durable task facts show an explicit untracked result and never automatically repeat paid generation. Startup settles interrupted previous-process tasks as failures rather than leaving them waiting forever. Single-image retries, variations and direct Drawing Panel generation use synchronous mode.

The concurrency setting limits actual upstream image requests, not pending receipts. Lifecycle logs distinguish admission, request start, terminal commit, callback enqueue, IPC forwarding, frontend consumption, and notification queued/sent. A library image or a generation-success log does not establish successful chat delivery.

### Reference Paths and Runtime Limits

`imagegen-generate` accepts inline `data` or file references in `images`. Both `images[].path` and the `path` parameter of `imagegen-image-describe` accept three forms:

1. **Absolute disk path**, such as `C:/Users/name/photo.png`. Use only trusted files you have permission to read.
2. **Chat upload**, such as `upload/2026-07-25/hash.png`. The native layer still resolves this relative to the application database directory. You can reuse the `[Reference image #N ...]` block for an uploaded attachment.
3. **Indexed generated image**, such as `image/2026-07-25/result.png`. Pass the image block's `path` from the ComfyUI receipt unchanged. The native layer checks the library index and resolves the path against the active library root, even after migration. Do not prepend the default directory. Placing a file in the directory does not make it an indexed generated image.

Neither relative form allows `..` traversal. ComfyUI receipts return only library-relative image paths, never `absolutePath`. Absolute paths remain valid as tool inputs.

`native/crates/snow-mcp/src/servers/imagegen/reference_image.rs` allows up to 14 images per `images` group or legacy `requestImages` group. The 20 MiB per-image limit applies to the base64 payload for inline data and to the file before encoding for path inputs. The tool description recommends at most five images for compatibility. Individual models or workflows may impose stricter limits.

### Tool Parameters (`imagegen-generate`)

| Param               | Type    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`            | string  | Description or edit instruction. Required except for ComfyUI Upscale and Process (see section 3). Use parallel calls for independent requests.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `prompts`           | array   | **Legacy, not recommended**: a different prompt per image `["prompt 1", "prompt 2", ...]` (1-8 items; overrides `n`). To generate several different images, fire **multiple parallel calls** (one call per image with its own single `prompt`) instead of packing prompts into one call                                                                                                                                                                                                                                                                                                         |
| `images`            | array   | Reference images `[{data, mimeType}]` or `[{path, mimeType}]`. Use an absolute path, a chat upload (`upload/...`) or an indexed generated image (`image/...`). Up to 14 per group; see size limits above. Ignored when `requestImages` is present.                                                                                                                                                                                                                                                                                                                                              |
| `requestImages`     | array   | **Legacy, not recommended**: a different reference-image group per request `[[group 1...], [group 2...], ...]` (shape same as `images`), group count must equal the request count (= `prompts` length or `n`, 1-8). To restyle several source images, fire **multiple parallel calls** (one call per source image with its own `images` group) instead                                                                                                                                                                                                                                          |
| `model`             | string  | Override the configured model; OpenAI: `gpt-image-1`/`gpt-image-2`/`gpt-image-2.6-sunburst` (flare)/`dall-e-3`; Gemini: `gemini-nano-banana-2.1` (latest)/`gemini-3.1-flash-image`/`gemini-3.1-flash-lite-image`/`gemini-3-pro-image`/`gemini-2.5-flash-image`; NovelAI: `nai-diffusion-5-full`/`nai-diffusion-4-5-full`/`nai-diffusion-4-full` etc. (native protocol, see the NovelAI channel section above)                                                                                                                                                                                   |
| `provider`          | string  | Channel ID, name or protocol (e.g. `openai`, `gemini`, `novelai`, `comfyui`); defaults to `auto`. For ComfyUI, set `model` to the model route.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `size`              | string  | OpenAI: a resolution like `1024x1024` or `auto`; the `gpt-image-2` family supports a custom `WIDTHxHEIGHT` (validated before sending: multiples of 16 / ratio 1:3–3:1 / max side 3840 / total pixels 655360–8294400, out-of-range values raise an explicit error); for GPT Image 2.6 GIF this is the frame size and is proportionally reduced to fit the frame-sheet pixel budget for `frameCount`; Gemini: `1K`/`2K`/`4K` (imageSize) or an aspect ratio like `16:9` (aspectRatio), combinable as `16:9@2K` to set both; NovelAI: `WIDTHxHEIGHT` (e.g. `832x1216`, omitted → upstream default) |
| `quality`           | enum    | `low` / `medium` / `high` / `xhigh` / `max` / `auto` (`gpt-image-2.5`+ adds xhigh/max); Gemini only accepts `low`/`medium`/`high` (`auto` is ignored, i.e. the provider default quality is used)                                                                                                                                                                                                                                                                                                                                                                                                |
| `complexity`        | enum    | OpenAI `gpt-image-2.6`: generation complexity `low` / `medium` / `high` (optional; when omitted the upstream default is high)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `outputFormat`      | enum    | OpenAI: `png` / `jpeg` / `webp` / `svg` / `gif`; svg/gif are text-to-image only (image edits raise an explicit error), svg requires a single image (n=1), and svg/gif never send stream/partial_images/output_compression; GIF frame sizes are fitted to the frame-sheet budget automatically                                                                                                                                                                                                                                                                                                   |
| `frameCount`        | number  | GPT Image 2.6 GIF: 2–16 frames (upstream default 9 when omitted); the frame count participates in the frame-sheet pixel budget                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `frameDurationMs`   | number  | GPT Image 2.6 GIF: per-frame delay 20–2000 ms (upstream default 200; rounded to 10 ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `outputCompression` | number  | OpenAI JPEG/WebP compression 0-100                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `n`                 | number  | **Legacy, not recommended** for multiple images: 1-8 (default 1). To generate several images, fire **multiple parallel calls** (one call per image) instead of raising `n`; kept for backward compatibility only — n>1 fans out to n concurrent sub-requests of the SAME prompt (one image each — relays/upstreams reject n>1 in a single request) and returns the whole batch at once, persisting every image. Streaming preview is disabled when n>1. `dall-e-3` always returns 1. Passing `prompts` sets the request count from its length                                                   |
| `personGeneration`  | enum    | Gemini: `dont_allow` (default) / `allow_all` / `allow_adult`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `webSearch`         | boolean | Gemini Google Search grounding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `stream`            | boolean | Streaming preview (defaults to the setting)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `inputFidelity`     | enum    | OpenAI edits: `low` / `high` / `auto` (not supported by gpt-image-2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `markup`            | boolean | OpenAI image edits (`gpt-image-2.6`+): markup editing — the FIRST `images` entry is the annotation layer; mutually exclusive with `mask` (passing both raises an explicit error)                                                                                                                                                                                                                                                                                                                                                                                                                |
| `mask`              | object  | Inpainting mask: `{data, mimeType}` or `{path, mimeType}`. OpenAI sends it as the multipart `mask` part; NovelAI uses it for `infill`. Mutually exclusive with `markup`; requires at least one reference image. For a ComfyUI Mask role, use the corresponding slot in `images`.                                                                                                                                                                                                                                                                                                                |
| `background`        | enum    | OpenAI: `opaque` (default) / `transparent` / `auto`; falls back to `opaque` automatically when the model lacks transparency support (e.g. gpt-image-2). For a transparent background (sticker / cutout / desktop pet) pick **`gpt-image-1`** with `outputFormat="png"` — it is the only model that actually outputs transparency; gpt-image-2 silently downgrades the request and dall-e-3 / Gemini ignore the parameter entirely                                                                                                                                                               |
| `moderation`        | enum    | OpenAI: `auto` (default) / `low` (less filtering)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `safetyIdentifier`  | string  | OpenAI: optional content-provenance identifier (max 128 characters), sent as `safety_identifier`; new code never sends a `user` field                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `negativePrompt`    | string  | ComfyUI: supply only for a writable negative prompt input. Omit to keep the workflow’s negative prompt. Negative prompt (visual attributes to avoid, comma-separated): Gemini Imagen writes it into `generationConfig.negativePrompt`; NovelAI maps it to the API's `uc` field. Nano Banana and OpenAI do not support it (ignored)                                                                                                                                                                                                                                                              |
| `seed`              | integer | Non-negative integer; `-1` is rejected. ComfyUI keeps the template seed when omitted in tool calls or left blank in a drawing preset. Only the drawing panel without a preset randomizes a blank ComfyUI seed, and only when the contract is ready and the seed is writable.                                                                                                                                                                                                                                                                                                                    |
| `params`            | object  | ComfyUI custom inputs by writable semantic key (e.g. `steps`, `cfg`). Explicit values override preset defaults.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `thinkingLevel`     | enum    | **Gemini image models only**: written to `generation_config.thinking_level`; supported levels differ per model (Nano Banana 2.1: `minimal`/`medium`/`high`; Gemini 3 Pro Image: `high`). OpenAI image endpoints have no such parameter, so the settings panel hides it for OpenAI channels                                                                                                                                                                                                                                                                                                      |
| `imageSearch`       | boolean | Gemini Nano Banana 2.1 / 3.1 Flash Image: Google Image Search grounding (requires displaying search suggestions)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

> When multiple channels are enabled, the `provider` parameter wins; otherwise the
> provider is derived from the configuration. OpenAI edits use `/images/edits`
> (multipart), Gemini edits use `inlineData` multimodal prompts; the Gemini
> Nano Banana family uses the Interactions API.
> Streaming previews are implemented per protocol: OpenAI parses
> `image_generation.partial_image` SSE events; Gemini Nano Banana 2+ parses
> Interactions API `step.delta` events (only `image` deltas from the
> `model_output` step; intermediate drafts from `thought` steps are discarded);
> legacy Gemini uses `streamGenerateContent` `inlineData` deltas.

## 5. Image Library Management

Generated images are saved automatically in the **image library**
(default directory `~/.snowapp/image/` + SQLite `image_library` index), viewable and
manageable in **Sidebar → Image Library** (or `app-control-openSettings
page=image-library`):

| Capability            | Description                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browse and filter     | The default view is an **album card wall** (one cover card per album); click into the image grid. Lists images newest-first with thumbnails and model/date metadata. Select **All**, **Uncategorized**, or a specific album, then combine that with aspect-ratio (landscape/square/portrait), time (today/7d/30d), provider, and model filters. Click an image to open the lightbox |
| Search                | The top search box does fuzzy matching over **file name / prompt / model / provider**; typing a keyword switches from the album card wall to the image grid automatically                                                                                                                                                                                                           |
| Album organization    | Create and rename albums, then use each image's album selector to move it into an album or back to **Uncategorized**; you can also **drag an image directly onto an album card** to classify it. Album deletion requires confirmation; its images are **kept** and all move to **Uncategorized**                                                                                    |
| Batch operations      | Multi-select images to enter batch mode and reveal a batch toolbar: **move into album** (including back to Uncategorized) and **batch delete** (deleted one by one; a failure does not stop the rest)                                                                                                                                                                               |
| Manual import         | Click **Import** and pick local image, video, or audio files; they are streamed into the library directory and indexed, then appear in the list. Multiple selection is supported                                                                                                                                                                                                    |
| Download              | Download the current media item under its original file name from either the library card or the lightbox toolbar                                                                                                                                                                                                                                                                   |
| Delete image          | Requires confirmation; afterwards the disk file **and** index row are removed together, and conversation messages referencing the image are rewritten (references become invalid instead of dangling)                                                                                                                                                                               |
| Custom save directory | In **General settings → Storage & resources → Storage locations → Image library**, check the current folder, choose **Change folder** or select **Use default** to return to `~/.snowapp/image/`.                                                                                                                                                                                   |

In addition, the unified Media Library supports **images, video, and audio** (`src/renderer/components/sidebar/ImageLibraryPanel.tsx`, `native/crates/snow-storage/src/media_library.rs`, `src/main/app/pluginMediaProtocol.ts`):

- **Media kind and source filters**: filter by kind (All / Images / Videos / Audio) and source tag (Native Gen / External Gen / Code Output / Chat Upload / Imported), with `IntersectionObserver` lazy video thumbnails.
- **Range-based large video streaming**: `plugin-media://library/` serves video files with HTTP Range (`206 Partial Content`) responses so large videos play without loading entire binaries into renderer memory.
- **Cross-conversation reuse**: jump directly to the source conversation, send any item to the chat composer, or set it as a drawing reference (`src/renderer/utils/chatInputInsertBus.ts`, `src/renderer/utils/drawingReferenceBus.ts`).
- **Legacy migration**: one-click migration (`migrateLegacyImages`) extracts legacy embedded base64 images from historical messages onto disk and indexes them.

Albums are an organizational lifecycle over library index data, not the lifetime of image files: **deleting an album never deletes its images**, and moving an image changes only its classification. A physical file and index row are removed only by **Delete image** or when conversation deletion explicitly selects **Delete images too**.

Related behaviors:

- **Remote-URL results are downloaded & persisted**: when the upstream only
  returns a URL, the tool downloads it into the library (30s timeout / 50MB
  cap / content-type check), so expired links never break the gallery;
- **Cascading delete on conversation removal**: deleting a conversation with
  "don't keep images" cascades deletion of its referenced library images
  (physical files + index rows);
- **Backup**: the library defaults to `~/.snowapp/image/` — include it in
  backups (see [3-reference/4-data-storage-locations](../3-reference/4-data-storage-locations.md)).

### 5.1 Generation and Persistence Flow

Saved images are indexed in SQLite `image_library`. When a cloud provider returns only a remote URL, the tool downloads and saves the image, keeping the link as a fallback if the download fails.

**One ComfyUI workflow can produce multiple images.** This is different from submitting independent requests in parallel. Snow automatically retries only a failed HTTP `/view` download, once for that file. Decoding and library write failures do not trigger a retry. Snow does not resubmit the workflow or offer a manual download retry button. Saved images remain available; `missingOutputs` in the receipt lists missing items and the reasons.

```mermaid
flowchart LR
    A[User attachment] --> V[Runtime validation]
    P["Absolute path, upload/... or indexed generated image under image/..."] --> V
    V --> G[Cloud image provider]
    V --> W[ComfyUI workflow]
    W --> D
    G --> R[Base64 data or remote URL]
    R --> D[Decode or download]
    D --> F[Library file image/...]
    F --> S[SQLite image_library]
    S --> C{Consecutive generation calls}
    C -->|1| O[Single conversation card]
    C -->|2 or more| H[ImageGenGallery]
    X[Delete conversation] --> K{Delete images too}
    K -->|Off by default| S
    K -->|Selected| Z[Delete files and index rows]
```

Deleting a conversation **keeps library images by default**. Physical files and index rows are removed only when **Delete images too** is selected in the confirmation dialog. The `upload/...` conversation upload area is outside the `image/...` library migration scope.

### 5.2 Library Directory Migration Boundaries

If there are no indexed files to migrate, Snow can switch directories directly. Otherwise, change or reset the folder in General settings. Writing `imageLibraryDir` directly cannot bypass migration.

1. `prepare` collects valid indexed `image/...` files and posters and writes a migration journal. It excludes `upload/...` and unindexed files. Neither directory may contain the other.
2. Snow **copies in batches and verifies each file by content**. It records the checksum and whether it created the copy. It reuses identical files at the same relative path but stops on conflicting content instead of overwriting it.
3. Before committing, Snow checks the index again, copies newly added files and verifies both source and destination. **Any copy, catch-up or verification failure blocks the switch**. The original directory stays active.
4. The library root changes only when `commit` successfully writes `image_library_dir`. **Originals remain on the old drive.** Allow space for both copies and keep a separate backup of important files.

Cancelling, closing the panel or encountering an error before commit triggers a rollback attempt. Snow removes only copies created by this migration, and only if both source and destination still match the recorded checksum. It keeps pre-existing files, changed copies and any copy it cannot safely verify. After an interruption, startup checks the active directory setting and journal. It rolls back uncommitted changes under the same rules. After a commit, it verifies migrated files still in the index at the new location and closes the journal without deleting the originals.

## 6. Managing via the config-manage Tool (AI / CLI)

`imagegen` is a database-backed scope of the `config-manage` tool (same source as the
app database, takes effect immediately):

| Operation          | Example                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List channel state | `config-manage action=list` + `scope: "imagegen"` → enabled / model / configured per channel, plus the global `maxConcurrentImages` and `timeoutSecs` (generation timeout in seconds)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Read config        | `config-manage action=get` + `scope: "imagegen"` + `key: "openai"` (omit `key` for the full settings); read the concurrency cap with `key: "maxConcurrentImages"`, the timeout with `key: "timeoutSecs"`                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Write config       | `config-manage action=set` + `scope: "imagegen"` + `value: {openai: {...}}` (partial updates merge; omitted fields keep their previous values); full example `value: {openai: {baseUrl: "https://api.example.com/v1", apiKey: "sk-...", model: "gpt-image-1", enabled: true}}` — Auto adds `/v1` to bare OpenAI hosts; Gemini needs its version segment (default `.../v1beta`). Set `requestOptions.baseUrlMode` to `custom` to send the exact URL; adjust the concurrency cap alone with `value: {maxConcurrentImages: 6}` (clamped to 1–8); adjust the timeout alone with `value: {timeoutSecs: 600}` (clamped to 60–3600) |
| Clear config       | `config-manage action=delete` + `scope: "imagegen"` (hides the generation tool again; requires `confirmed: true` after user approval)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

> **Key safety**: `apiKey` values are always returned masked (e.g.
> `sk-e****7890`) — plaintext secrets are never exposed. Writes merge per
> channel; fields you omit keep their previous values.

## 7. Troubleshooting

| Symptom                                              | Cause & fix                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The AI cannot see the generation tool                | Check that the channel is enabled and has a usable model. Cloud channels also require `apiKey`; local ComfyUI does not.                                                                                                                                                                                                                                                                                                                                |
| 401/403 errors                                       | Check the channel API key & Base URL; the key may be expired                                                                                                                                                                                                                                                                                                                                                                                           |
| 400 errors                                           | Model-capability validation is built in (`dall-e-3`/`imagen` image-to-image, image count, size and quality are intercepted or clamped before the request is sent); if a 400 still comes back, the error message carries a fix hint and the agent usually retries successfully on its own. Manual checks: `n` above the model's limit, a size/quality outside the model's supported set, or image-to-image on a text-to-image-only model                |
| Channel enabled but unusable                         | Confirm the model is filled in — an empty model means unconfigured                                                                                                                                                                                                                                                                                                                                                                                     |
| Missing ComfyUI workflow or controls                 | Check the service, endpoint, workflow copy and required nodes, then reload. For missing controls, check the output branch, visibility and permissions. All operations except `upscale` and `process` need a writable prompt.                                                                                                                                                                                                                           |
| Image-to-image not working                           | Make sure a reference image is attached and the prompt is an edit instruction                                                                                                                                                                                                                                                                                                                                                                          |
| Broken image icon in the AI reply body               | When the model references generated images by local relative paths (`image/...` library or `upload/...`) in Markdown, the renderer resolves them to data URLs via IPC; if it still breaks, confirm the file still exists (deleting a library image rewrites the conversations that reference it)                                                                                                                                                       |
| Slow generation                                      | Disable streaming preview; use `low` quality or a Lite model                                                                                                                                                                                                                                                                                                                                                                                           |
| How do I control concurrency for many images at once | Parallel generation = **multiple separate calls**, controlled by Settings → API configuration → Image models → **Max concurrent generations** (1–8, default 4): at most that many calls run at once, excess calls queue automatically and start as one finishes. Lower the cap if your provider rate-limits (429). The legacy `n` (concurrent sub-requests inside one call) stacks with parallel calls and may overwhelm weak relays — not recommended |
| Imagen model errors                                  | Imagen is deprecated (shut down 2026-08-17); use the Nano Banana family                                                                                                                                                                                                                                                                                                                                                                                |

## 8. References

- Full tool parameters: the `imagegen` section of
  [3-reference/2-builtin-tools-reference](../3-reference/2-builtin-tools-reference.md)
- Storage locations: [3-reference/4-data-storage-locations](../3-reference/4-data-storage-locations.md)
