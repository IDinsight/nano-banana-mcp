#!/usr/bin/env node

/**
 * Minimal MCP server for Nano Banana Pro image generation.
 *
 * Exposes five tools:
 *   - set_model: switch between Gemini image models at runtime
 *   - set_resolution: change the default image resolution
 *   - generate_image: create an image from a text prompt
 *   - generate_image_batch: create multiple images from an array of prompts
 *   - edit_image: edit an image (fetched from a URL) with instructions
 *
 * Images are never written to local disk. Each image is returned inline for viewing
 * and, when Firebase Storage is configured, uploaded there with a signed URL returned
 * so it can be pulled into other environments (e.g. to embed in a document).
 *
 * Requires GEMINI_API_KEY. Firebase Storage is optional (see config below).
 *
 * This file is both the stdio entry point (`node build/index.js`, unchanged) and,
 * via the exported buildServer() factory, the tool implementation used by the
 * Streamable HTTP entry point (`node build/http.js`, see http.ts).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GoogleGenAI } from "@google/genai";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { KNOWN_MODELS, getSettings } from "./session.js";

/** Expand a leading ~ or ~/ to the user's home directory (env vars aren't shell-expanded). */
function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_API_KEY) {
  // stderr is safe for logging in stdio MCP servers (stdout is reserved for JSON-RPC)
  console.error("ERROR: GEMINI_API_KEY environment variable is not set.");
  console.error("Get a key at https://aistudio.google.com/apikey");
  process.exit(1);
}

// The active model / resolution / signed-URL lifetime are per-session settings,
// read and written through getSettings() (see session.ts). In stdio mode this is
// a single process-wide object (previous behavior); in HTTP mode each session
// gets its own. sharp compression (enforceMaxSize) is what actually keeps files small.

// Images are only compressed if they exceed this file size (bytes). Since images are
// no longer returned inline, this is just a cap on the stored file size, not the tool result.
// Override with NANO_BANANA_MAX_IMAGE (in bytes). Default 500KB.
const MAX_IMAGE_BYTES = parseInt(process.env.NANO_BANANA_MAX_IMAGE || "512000", 10);

// Whether generate/edit include an inline image preview (MCP Apps HTML widget) by default.
// Off → tools return URL/text only, which also keeps the tool result small. Each call can
// override this with an `inline_preview` argument. Set NANO_BANANA_INLINE_PREVIEW=false to
// default it off.
const INLINE_PREVIEW_DEFAULT = process.env.NANO_BANANA_INLINE_PREVIEW !== "false";

// Timeout (ms) for each external operation (Gemini call, Firebase upload, edit-image fetch).
// A stuck call fails cleanly after this instead of hanging until the MCP client aborts the turn.
// Override with NANO_BANANA_TIMEOUT_MS. Default 60s.
const OP_TIMEOUT_MS = parseInt(process.env.NANO_BANANA_TIMEOUT_MS || "60000", 10);

// ---------------------------------------------------------------------------
// Firebase Storage (optional) — lets images cross into other environments via a URL.
//
// The MCP server uploads each image to a Firebase Storage bucket and hands back a
// time-limited signed URL. Another environment (e.g. Claude's sandbox) can download
// that URL directly — no credentials leave this process, and the bytes never travel
// through the model as text.
//
// Configure with EITHER:
//   (a) a path to the service-account JSON file (recommended):
//       SERVICE_ACCOUNT_KEY_PATH   e.g. "/Users/you/keys/firebase-sa.json"
//       FIREBASE_STORAGE_BUCKET    e.g. "my-project.appspot.com"
//   (b) the individual credential fields (fallback):
//       FIREBASE_STORAGE_BUCKET, FIREBASE_PROJECT_ID,
//       FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY
// Optional:
//   FIREBASE_SIGNED_URL_MINUTES   default signed-URL lifetime in minutes (default 30)
//   FIREBASE_OBJECT_TTL_DAYS      auto-delete objects older than this many days (default 1)
// ---------------------------------------------------------------------------

// The default signed-URL lifetime (FIREBASE_SIGNED_URL_MINUTES, default 30) lives in
// the per-session settings (session.ts), mutable at runtime via the set_url_lifetime tool.

// Auto-delete objects older than this many days (applied as a bucket lifecycle rule).
const OBJECT_TTL_DAYS = parseInt(process.env.FIREBASE_OBJECT_TTL_DAYS || "1", 10);

// firebase-admin is imported lazily only if configured, so the server runs fine without it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let firebaseBucket: any = null;

/**
 * Try to apply an age-based lifecycle rule so uploaded objects auto-delete after OBJECT_TTL_DAYS.
 * This runs on the bucket itself in Google Cloud, so deletion happens regardless of whether this
 * server is running. Best-effort: if the service account lacks storage.buckets.update permission,
 * it logs a warning and the rule must be set manually (see README).
 */
export async function ensureLifecycleRule(): Promise<void> {
  if (!firebaseBucket) return;
  try {
    const [metadata] = await firebaseBucket.getMetadata();
    const existing = metadata?.lifecycle?.rule ?? [];
    // Only set it if a matching age-based delete rule isn't already present.
    const alreadySet = existing.some(
      (r: { action?: { type?: string }; condition?: { age?: number } }) =>
        r.action?.type === "Delete" && r.condition?.age === OBJECT_TTL_DAYS
    );
    if (alreadySet) {
      console.error(`[firebase] lifecycle rule already set (delete after ${OBJECT_TTL_DAYS}d)`);
      return;
    }
    await firebaseBucket.setMetadata({
      lifecycle: {
        rule: [{ action: { type: "Delete" }, condition: { age: OBJECT_TTL_DAYS } }],
      },
    });
    console.error(`[firebase] lifecycle rule applied: delete objects after ${OBJECT_TTL_DAYS}d`);
  } catch (err) {
    console.error(
      `[firebase] could not set lifecycle rule (set it manually — see README): ` +
      `${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function initFirebase(): Promise<void> {
  const bucketName = process.env.FIREBASE_STORAGE_BUCKET;
  const keyPath = process.env.SERVICE_ACCOUNT_KEY_PATH
    ? expandHome(process.env.SERVICE_ACCOUNT_KEY_PATH)
    : undefined;

  // A bucket name is required to enable uploads; without it the server still runs
  // (images are returned inline only).
  if (!bucketName) {
    console.error("[firebase] disabled — FIREBASE_STORAGE_BUCKET not set (images returned inline only)");
    return;
  }

  try {
    const { initializeApp, applicationDefault, cert, getApps } = await import("firebase-admin/app");
    const { getStorage } = await import("firebase-admin/storage");

    // Build the credential from a key file if provided, else from individual vars.
    let credential;
    if (keyPath) {
      if (!fs.existsSync(keyPath)) {
        console.error(`[firebase] disabled — SERVICE_ACCOUNT_KEY_PATH not found: ${keyPath}`);
        return;
      }
      const sa = JSON.parse(fs.readFileSync(keyPath, "utf8"));
      credential = cert({
        projectId: sa.project_id,
        clientEmail: sa.client_email,
        privateKey: sa.private_key,
      });
    } else {
      const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
      const privateKey = process.env.FIREBASE_PRIVATE_KEY;
      const projectId = process.env.FIREBASE_PROJECT_ID;
      if (clientEmail && privateKey && projectId) {
        credential = cert({
          projectId,
          clientEmail,
          // Env vars often store the key with literal "\n" — normalize to real newlines.
          privateKey: privateKey.replace(/\\n/g, "\n"),
        });
      } else {
        // No key file and no explicit credential vars — fall back to Application
        // Default Credentials. On Cloud Run this is the runtime service account
        // (no key file needed). Note: signed URLs via ADC use the IAM signBlob
        // API, so the runtime service account needs roles/iam.serviceAccountTokenCreator.
        console.error("[firebase] no explicit credentials — using Application Default Credentials");
        credential = applicationDefault();
      }
    }

    if (getApps().length === 0) {
      initializeApp({ credential, storageBucket: bucketName });
    }
    firebaseBucket = getStorage().bucket();
    console.error(`[firebase] enabled (bucket: ${bucketName})`);
  } catch (err) {
    console.error(`[firebase] init failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Outcome of an upload attempt. The three cases are kept distinct so callers can report
 * them differently: a successful upload, Firebase being disabled (not configured), or an
 * upload that was attempted but failed (bad credentials, permissions, timeout, …).
 * The previous contract collapsed the last two into `null`, so a genuine failure was
 * indistinguishable from "not configured" — which sent users looking in the wrong place.
 */
type UploadResult =
  | { ok: true; url: string }
  | { ok: false; reason: "disabled" }
  | { ok: false; reason: "failed"; error: string };

/**
 * Upload a buffer to Firebase Storage and return a time-limited signed URL.
 * Never throws — failures are returned as a typed result the caller can surface.
 */
async function uploadToFirebase(
  buffer: Buffer,
  filename: string,
  mimeType: string
): Promise<UploadResult> {
  if (!firebaseBucket) return { ok: false, reason: "disabled" };
  try {
    const objectPath = `nano-banana/${filename}`;
    const file = firebaseBucket.file(objectPath);
    await withTimeout(
      file.save(buffer, { contentType: mimeType, resumable: false }),
      OP_TIMEOUT_MS,
      "Firebase upload"
    );

    const [url] = await withTimeout<[string]>(
      file.getSignedUrl({
        action: "read",
        expires: Date.now() + getSettings().signedUrlMinutes * 60 * 1000,
      }),
      OP_TIMEOUT_MS,
      "Firebase signed-URL"
    );
    return { ok: true, url };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`Firebase upload failed: ${error}`);
    return { ok: false, reason: "failed", error };
  }
}


// Initialize the Google GenAI client
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Generate a timestamped filename like 2026-07-14_143052_a1b2.png */
function makeFilename(prefix: string): string {
  const now = new Date();
  const ts = now.toISOString().replace(/[-:T]/g, "").slice(0, 15);
  const rand = Math.random().toString(36).slice(2, 6);
  return `${prefix}_${ts}_${rand}.png`;
}

/**
 * Race a promise against a timeout. Rejects with a labelled error if it doesn't settle in time,
 * so a stuck external call fails cleanly instead of hanging until the MCP client gives up.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)),
      ms
    );
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/**
 * Build an MCP Apps HTML resource block that renders the image inline in the client.
 * The image is embedded as a data URI (not an external URL) to avoid the widget
 * sandbox CSP that blocks external image domains.
 */
function buildPreviewResource(base64: string, mimeType: string, filename: string) {
  const html =
    `<img src="data:${mimeType};base64,${base64}" ` +
    `alt="generated image" ` +
    `style="max-width:100%;height:auto;display:block;border-radius:8px" />`;
  return {
    type: "resource" as const,
    resource: {
      uri: `ui://nano-banana/${filename}`,
      mimeType: "text/html",
      text: html,
    },
  };
}

/**
 * Compress an image only if it exceeds MAX_IMAGE_BYTES. Images under the threshold are
 * returned untouched (original format preserved). Over the threshold, it steps JPEG quality
 * down, then resizes if needed, until the file fits.
 * Returns { buffer, mimeType } — mimeType becomes image/jpeg only if recompression happened.
 */
async function enforceMaxSize(
  input: Buffer,
  originalMimeType: string
): Promise<{ buffer: Buffer; mimeType: string }> {
  // Under the size limit — leave it exactly as-is (keeps original format/quality).
  if (input.length <= MAX_IMAGE_BYTES) {
    return { buffer: input, mimeType: originalMimeType };
  }

  // Too large: try decreasing JPEG quality at full dimensions first.
  for (const q of [85, 70, 55, 40, 30]) {
    const buf = await sharp(input).jpeg({ quality: q }).toBuffer();
    if (buf.length <= MAX_IMAGE_BYTES) {
      return { buffer: buf, mimeType: "image/jpeg" };
    }
  }

  // Still too large: resize down in steps.
  const meta = await sharp(input).metadata();
  const longest = Math.max(meta.width || 1024, meta.height || 1024);
  for (let scale = 0.85; scale >= 0.2; scale -= 0.15) {
    const dim = Math.round(longest * scale);
    const buf = await sharp(input)
      .resize(dim, dim, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 60 })
      .toBuffer();
    if (buf.length <= MAX_IMAGE_BYTES) {
      return { buffer: buf, mimeType: "image/jpeg" };
    }
  }

  // Last resort.
  const tiny = await sharp(input).resize(512, 512, { fit: "inside" }).jpeg({ quality: 50 }).toBuffer();
  return { buffer: tiny, mimeType: "image/jpeg" };
}

/**
 * Call Gemini's generateContent with image output enabled.
 * Returns { text, imageBase64, mimeType } or throws on failure.
 */
async function callGemini(
  // ContentListUnion accepts: string, Part[], Content[], etc.
  // We use string for text-only prompts, or an array of Part objects for multimodal.
  contents: string | Array<Record<string, unknown>>,
  model: string,
  aspectRatio?: string,
  resolution?: string
): Promise<{ text: string | null; imageBase64: string | null; mimeType: string }> {
  // Build the config — request an image in the response
  const config: Record<string, unknown> = {
    responseModalities: ["TEXT", "IMAGE"],
  };

  // imageConfig is the correct field for controlling aspect ratio and size.
  // imageSize accepts only "1K", "2K", "4K" (default "1K"). aspectRatio accepts
  // "1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9".
  const imageConfig: Record<string, string> = {
    imageSize: resolution || getSettings().currentResolution,
  };
  if (aspectRatio) {
    imageConfig.aspectRatio = aspectRatio;
  }
  config.imageConfig = imageConfig;

  const response = await withTimeout(
    ai.models.generateContent({ model, contents, config }),
    OP_TIMEOUT_MS,
    "Gemini image generation"
  );

  // Extract text and image parts from the response
  let text: string | null = null;
  let imageBase64: string | null = null;
  let mimeType = "image/png";

  const parts = response?.candidates?.[0]?.content?.parts ?? [];
  for (const part of parts) {
    if ((part as { text?: string }).text) {
      text = (part as { text: string }).text;
    }
    if ((part as { inlineData?: { data: string; mimeType: string } }).inlineData) {
      const inline = (part as { inlineData: { data: string; mimeType: string } }).inlineData;
      imageBase64 = inline.data;
      mimeType = inline.mimeType || "image/png";
    }
  }

  return { text, imageBase64, mimeType };
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

/**
 * Build a fresh McpServer with all tools registered.
 * stdio mode builds a single one for the process; HTTP mode (http.ts) builds
 * one per session so concurrent clients don't share protocol state.
 */
export function buildServer(): McpServer {
  const server = new McpServer({
    name: "nano-banana-pro",
    version: "1.0.0",
  });

  // ---- Tool: set_model --------------------------------------------------------

  server.registerTool(
    "set_model",
    {
      title: "Set Image Model",
      description:
        "Switch the Gemini image model used by generate_image and edit_image. " +
        "Options: 'nano-banana-3' (the default; newest, ~$0.03/img at 1K, ~$0.05 at 2K), " +
        "'nano-banana-pro' (highest quality, ~$0.09/img), " +
        "'nano-banana-2' (previous Flash, preview, ~$0.05/img), " +
        "'nano-banana' (original Flash, fastest, ~$0.04/img). " +
        "You can also pass a raw Gemini model ID directly.",
      inputSchema: z.object({
        model: z
          .string()
          .describe(
            "Model name: 'nano-banana-3', 'nano-banana-pro', 'nano-banana-2', 'nano-banana', " +
            "or a raw Gemini model ID like 'gemini-3-pro-image-preview'"
          ),
      }),
    },
    async ({ model }) => {
      // Resolve friendly name → model ID, or accept a raw ID
      const settings = getSettings();
      const resolvedModel = KNOWN_MODELS[model.toLowerCase()] ?? model;
      const previousModel = settings.currentModel;
      settings.currentModel = resolvedModel;

      // Build a readable label for the response
      const friendlyName =
        Object.entries(KNOWN_MODELS).find(([, id]) => id === resolvedModel)?.[0] ??
        resolvedModel;

      return {
        content: [
          {
            type: "text" as const,
            text:
              `Model switched to: ${friendlyName} (${resolvedModel})` +
              (previousModel !== resolvedModel
                ? `\nPrevious model: ${previousModel}`
                : "\n(No change — this model was already active)"),
          },
        ],
      };
    }
  );

  // ---- Tool: set_resolution ---------------------------------------------------

  server.registerTool(
    "set_resolution",
    {
      title: "Set Image Resolution",
      description:
        "Set the source resolution the model generates at, for all subsequent generate/edit calls. " +
        "The API supports '1K' (default), '2K', and '4K'. Note that images are always compressed " +
        "to stay under the size limit regardless — higher values mainly affect source detail, not final file size.",
      inputSchema: z.object({
        resolution: z
          .enum(["1K", "2K", "4K"])
          .describe("Source resolution: '1K' (default), '2K', or '4K'"),
      }),
    },
    async ({ resolution }) => {
      const settings = getSettings();
      const previous = settings.currentResolution;
      settings.currentResolution = resolution;

      return {
        content: [
          {
            type: "text" as const,
            text:
              `Default resolution set to: ${resolution}` +
              (previous !== resolution
                ? `\nPrevious: ${previous}`
                : "\n(No change — already at this resolution)"),
          },
        ],
      };
    }
  );

  // ---- Tool: set_url_lifetime -------------------------------------------------

  server.registerTool(
    "set_url_lifetime",
    {
      title: "Set Signed URL Lifetime",
      description:
        "Set how long the download URLs returned by generate/edit stay valid, in minutes. " +
        "Default is 30. Shorten it for tighter confidentiality (a leaked link expires sooner) " +
        "or lengthen it if you need more time to fetch images. Applies to subsequent calls.",
      inputSchema: z.object({
        minutes: z
          .number()
          .int()
          .min(1)
          .max(10080)
          .describe("URL lifetime in minutes (1–10080, i.e. up to 7 days). Default 30."),
      }),
    },
    async ({ minutes }) => {
      const settings = getSettings();
      const previous = settings.signedUrlMinutes;
      settings.signedUrlMinutes = minutes;
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Signed URL lifetime set to ${minutes} minute(s) (was ${previous}).\n` +
              `New download URLs will expire ${minutes} minute(s) after they are generated.`,
          },
        ],
      };
    }
  );

  // ---- Tool: generate_image ---------------------------------------------------

  server.registerTool(
    "generate_image",
    {
      title: "Generate Image",
      description:
        "Generate an image from a text prompt, upload it to Firebase Storage, and return a signed " +
        "download URL. The image is compressed only if it exceeds the size limit. Nothing is written " +
        "to local disk and the image is not returned inline.",
      inputSchema: z.object({
        prompt: z.string().describe("Detailed description of the image to generate"),
        aspect_ratio: z
          .string()
          .optional()
          .describe("Aspect ratio, e.g. '1:1', '16:9', '9:16', '4:3'. Defaults to 1:1"),
        resolution: z
          .string()
          .optional()
          .describe("Source resolution: '1K' (default), '2K', or '4K'. Final file is always compressed to stay small"),
        inline_preview: z
          .boolean()
          .optional()
          .describe("Whether to include an inline image preview in the response. Defaults to the server's NANO_BANANA_INLINE_PREVIEW setting. Set false to return the URL only (smaller, faster response)."),
      }),
    },
    async ({ prompt, aspect_ratio, resolution, inline_preview }) => {
      try {
        const { text, imageBase64, mimeType } = await callGemini(
          prompt,
          getSettings().currentModel,
          aspect_ratio,
          resolution
        );

        if (!imageBase64) {
          return {
            content: [
              {
                type: "text" as const,
                text: "The model did not return an image. It may have been blocked by safety filters. " +
                      "Try rephrasing your prompt." +
                      (text ? `\n\nModel response: ${text}` : ""),
              },
            ],
          };
        }

        const rawBuffer = Buffer.from(imageBase64, "base64");

        // Compress only if the file exceeds the size limit.
        const { buffer: imageBuffer, mimeType: finalMime } = await enforceMaxSize(rawBuffer, mimeType);

        // Upload to Firebase Storage and get a signed URL. Nothing is written to local disk.
        const filename = makeFilename("gen");
        const upload = await uploadToFirebase(imageBuffer, filename, finalMime);

        const sizeKb = (imageBuffer.length / 1024).toFixed(0);
        const note = upload.ok
          ? `Image generated (${sizeKb} KB).\n` +
            `Download URL — expires in ${getSettings().signedUrlMinutes} min:\n${upload.url}\n` +
            `(Change the lifetime anytime with set_url_lifetime.)`
          : upload.reason === "disabled"
          ? `Image generated (${sizeKb} KB), but Firebase Storage is not configured so there is no URL to return. ` +
            `Set SERVICE_ACCOUNT_KEY_PATH and FIREBASE_STORAGE_BUCKET to enable uploads.`
          : `Image generated (${sizeKb} KB), but the upload to Firebase Storage failed, so there is no URL to return.\n` +
            `Error: ${upload.error}`;

        // Optionally include an inline preview (HTML widget with the image as a data URI).
        const showPreview = inline_preview ?? INLINE_PREVIEW_DEFAULT;
        const content: Array<
          ReturnType<typeof buildPreviewResource> | { type: "text"; text: string }
        > = [];
        if (showPreview) {
          content.push(buildPreviewResource(imageBuffer.toString("base64"), finalMime, filename));
        }
        content.push({ type: "text", text: note });
        return { content };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Image generation failed: ${msg}` }],
          isError: true,
        };
      }
    }
  );

  // ---- Tool: generate_image_batch ---------------------------------------------

  server.registerTool(
    "generate_image_batch",
    {
      title: "Generate Images (Batch)",
      description:
        "Generate multiple images from an array of prompts in a single call. " +
        "Each image is uploaded to Firebase Storage (when configured) and a signed download URL is returned. " +
        "Nothing is written to local disk and no inline previews are returned. " +
        "Returns a text summary with one download URL per prompt.",
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              prompt: z.string().describe("Description of the image to generate"),
              aspect_ratio: z
                .string()
                .optional()
                .describe("Aspect ratio, e.g. '1:1', '16:9'. Defaults to 1:1"),
              resolution: z
                .string()
                .optional()
                .describe("Source resolution: '1K' (default), '2K', or '4K'. Final file is always compressed to stay small"),
            })
          )
          .min(1)
          .max(20)
          .describe("Array of image generation requests (1–20 items)"),
      }),
    },
    async ({ items }) => {
      const results: string[] = [];
      let successCount = 0;
      let failCount = 0;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const label = `[${i + 1}/${items.length}]`;

        try {
          const { imageBase64, mimeType } = await callGemini(
            item.prompt,
            getSettings().currentModel,
            item.aspect_ratio,
            item.resolution
          );

          if (!imageBase64) {
            failCount++;
            results.push(`${label} SKIPPED (safety filter) — "${item.prompt}"`);
            continue;
          }

          const rawBuffer = Buffer.from(imageBase64, "base64");
          const { buffer: imageBuffer, mimeType: finalMime } = await enforceMaxSize(rawBuffer, mimeType);

          // Upload to Firebase Storage; no local disk.
          const filename = makeFilename("batch");
          const upload = await uploadToFirebase(imageBuffer, filename, finalMime);

          if (upload.ok) {
            successCount++;
            results.push(`${label} OK — ${upload.url}\n    Prompt: "${item.prompt}"`);
          } else if (upload.reason === "disabled") {
            // The image generated fine; there's just nowhere to store it. Still a success.
            successCount++;
            results.push(`${label} OK but no URL (Firebase not configured) — "${item.prompt}"`);
          } else {
            // Generation succeeded but the upload failed — this item yields no usable URL.
            failCount++;
            results.push(`${label} UPLOAD FAILED — "${item.prompt}"\n    Error: ${upload.error}`);
          }
        } catch (err) {
          failCount++;
          const msg = err instanceof Error ? err.message : String(err);
          results.push(`${label} FAILED — "${item.prompt}"\n    Error: ${msg}`);
        }
      }

      const summary =
        `Batch complete: ${successCount} succeeded, ${failCount} failed out of ${items.length} total.\n` +
        `Signed URLs valid ${getSettings().signedUrlMinutes} min.\n\n` +
        results.join("\n");

      return {
        content: [{ type: "text" as const, text: summary }],
        // Flag the whole call as an error only if nothing succeeded, so a caller checking
        // `isError` can tell a total failure from a partial one without parsing the text.
        ...(successCount === 0 ? { isError: true } : {}),
      };
    }
  );

  // ---- Tool: edit_image -------------------------------------------------------

  server.registerTool(
    "edit_image",
    {
      title: "Edit Image",
      description:
        "Edit an existing image using natural language instructions. " +
        "Provide the URL of the source image (e.g. a URL returned by generate_image) and describe the changes. " +
        "The edited image is uploaded to Firebase Storage and a signed URL is returned. Nothing touches local disk.",
      inputSchema: z.object({
        source_url: z.string().describe("URL of the image to edit (e.g. a signed URL from generate_image)"),
        prompt: z.string().describe("Description of the edits to make"),
        aspect_ratio: z
          .string()
          .optional()
          .describe("Aspect ratio for the output, e.g. '1:1', '16:9'"),
        resolution: z
          .string()
          .optional()
          .describe("Source resolution: '1K' (default), '2K', or '4K'. Final file is always compressed to stay small"),
        inline_preview: z
          .boolean()
          .optional()
          .describe("Whether to include an inline image preview in the response. Defaults to the server's NANO_BANANA_INLINE_PREVIEW setting. Set false to return the URL only."),
      }),
    },
    async ({ source_url, prompt, aspect_ratio, resolution, inline_preview }) => {
      try {
        // Fetch the source image over the network — no disk read.
        const resp = await fetch(source_url, { signal: AbortSignal.timeout(OP_TIMEOUT_MS) });
        if (!resp.ok) {
          return {
            content: [{ type: "text" as const, text: `Could not fetch source image (HTTP ${resp.status}).` }],
            isError: true,
          };
        }
        const inputMime = resp.headers.get("content-type") || "image/png";
        const base64Image = Buffer.from(await resp.arrayBuffer()).toString("base64");

        // Build the multimodal content: text instruction + image
        const contents = [
          { text: prompt },
          { inlineData: { mimeType: inputMime, data: base64Image } },
        ];

        const { text, imageBase64, mimeType } = await callGemini(
          contents,
          getSettings().currentModel,
          aspect_ratio,
          resolution
        );

        if (!imageBase64) {
          return {
            content: [
              {
                type: "text" as const,
                text: "The model did not return an edited image. " +
                      "The edit may have been blocked by safety filters." +
                      (text ? `\n\nModel response: ${text}` : ""),
              },
            ],
          };
        }

        const rawBuffer = Buffer.from(imageBase64, "base64");
        const { buffer: imageBuffer, mimeType: finalMime } = await enforceMaxSize(rawBuffer, mimeType);

        // Upload the edited image; no disk.
        const filename = makeFilename("edit");
        const upload = await uploadToFirebase(imageBuffer, filename, finalMime);

        const sizeKb = (imageBuffer.length / 1024).toFixed(0);
        const note = upload.ok
          ? `Edited image (${sizeKb} KB).\n` +
            `Download URL (valid ${getSettings().signedUrlMinutes} min):\n${upload.url}`
          : upload.reason === "disabled"
          ? `Edited image created (${sizeKb} KB), but Firebase Storage is not configured so there is no URL to return.`
          : `Edited image created (${sizeKb} KB), but the upload to Firebase Storage failed, so there is no URL to return.\n` +
            `Error: ${upload.error}`;

        const showPreview = inline_preview ?? INLINE_PREVIEW_DEFAULT;
        const content: Array<
          ReturnType<typeof buildPreviewResource> | { type: "text"; text: string }
        > = [];
        if (showPreview) {
          content.push(buildPreviewResource(imageBuffer.toString("base64"), finalMime, filename));
        }
        content.push({ type: "text", text: note });
        return { content };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Image editing failed: ${msg}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

// ---------------------------------------------------------------------------
// Process-level resilience (shared by both entry points)
//
// A long-lived server must not die silently on a stray async error. If the process
// exits, every in-flight and future request fails with an opaque error until it's
// restarted. These guards keep it alive where that's safe, and where it isn't, they
// log the real cause and shut down gracefully. `shutdown` is the entry point's own
// close routine (stdio server, or the HTTP server + sessions).
// ---------------------------------------------------------------------------

export function installProcessGuards(
  shutdown: (code: number, reason: string) => void | Promise<void>
): void {
  let shuttingDown = false;
  const once = (code: number, reason: string): void => {
    if (shuttingDown) return; // ignore repeated signals / a crash during shutdown
    shuttingDown = true;
    void Promise.resolve(shutdown(code, reason)).catch((err) => {
      console.error(`[shutdown] error while closing: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(code);
    });
  };

  // A rejected promise with no handler is almost always non-fatal here (a background
  // upload, an aborted fetch). Log it and keep serving rather than letting Node kill
  // the process — that opaque, whole-server death is exactly what we're avoiding.
  process.on("unhandledRejection", (reason) => {
    console.error(
      `[unhandledRejection] ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`
    );
  });

  // An uncaught exception leaves the process in an undefined state, so we don't keep
  // running — but we exit gracefully with the cause logged, and a non-zero code tells
  // the host (e.g. Cloud Run) to restart us.
  process.on("uncaughtException", (err) => {
    console.error(`[uncaughtException] ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    once(1, "uncaught exception");
  });

  // Terminal signals (client disconnect, Cloud Run stop): shut down cleanly, exit 0.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => once(0, `received ${signal}`));
  }
}

// ---------------------------------------------------------------------------
// Start the server over stdio
// ---------------------------------------------------------------------------

async function main() {
  await initFirebase();
  await ensureLifecycleRule();
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Nano Banana Pro MCP server running on stdio");

  installProcessGuards(async (code, reason) => {
    console.error(`[shutdown] ${reason} — closing server`);
    await server.close();
    process.exit(code);
  });
}

// Only start the stdio server when this file is the entry point (node build/index.js).
// http.ts imports buildServer/initFirebase from this module and must not trigger stdio.
const invokedAsScript =
  process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (invokedAsScript) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}