/**
 * Voice to Telugu - Supabase Edge Function: transcribe-and-translate
 *
 * Receives an audio file from the frontend, validates it, transcribes English
 * speech via a Whisper-compatible provider, translates the meaning into natural
 * conversational Roman Telugu via an OpenRouter-compatible provider, and
 * returns both text results.
 *
 * Audio is held in memory only during the request and is never written to
 * permanent storage or logged.
 */

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// CORS headers for browser-based frontend (GitHub Pages).
const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface TranslationResult {
  english_text: string;
  roman_telugu_text: string;
  transcription_provider: string;
  translation_provider: string;
  translation_error?: string;
}

interface ProviderError {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
}

// ---------------------------------------------------------------------------
// Audio validation (server-side). Audio is held in memory only.
// ---------------------------------------------------------------------------

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_DURATION_SECONDS = 300; // 5 minutes
const ALLOWED_AUDIO_TYPES = new Set([
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp3',
  'audio/webm',
  'audio/mp4',
  'audio/m4a',
  'audio/ogg',
  'audio/x-m4a',
]);

// Conservative estimated bitrates (bps) used only to bound duration when the
// container cannot be decoded server-side. Exact duration requires ffmpeg and
// is deferred to a later milestone; size is the hard gate.
const ESTIMATED_BITRATE_BPS = 64_000;

interface AudioValidation {
  valid: boolean;
  error?: string;
  estimatedDurationSeconds?: number;
}

function validateAudio(file: File): AudioValidation {
  if (!file) return { valid: false, error: 'No audio provided.' };
  if (file.size === 0) return { valid: false, error: 'Audio is empty.' };
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return { valid: false, error: 'Audio too large. Maximum size is 10 MB.' };
  }
  const type = (file.type || '').toLowerCase();
  if (!ALLOWED_AUDIO_TYPES.has(type) && !type.startsWith('audio/')) {
    return { valid: false, error: 'Unsupported audio type. Use WAV, MP3, WebM or M4A.' };
  }

  // Best-effort duration estimate from size; never the sole gate.
  const estimatedDurationSeconds = file.size * 8 / ESTIMATED_BITRATE_BPS;
  if (estimatedDurationSeconds > MAX_DURATION_SECONDS) {
    return {
      valid: false,
      error: `Audio is likely too long (estimated ${Math.round(estimatedDurationSeconds)}s). Maximum is ${MAX_DURATION_SECONDS} seconds.`,
      estimatedDurationSeconds,
    };
  }

  return { valid: true, estimatedDurationSeconds };
}

// ---------------------------------------------------------------------------
// Provider adapters (implemented in M5-M7). These are declared here so the
// request flow foundation is complete before wiring real providers.
// ---------------------------------------------------------------------------

/** Transcription provider adapter interface. */
interface TranscriptionAdapter {
  name: string;
  transcribe(audio: { buffer: Uint8Array; mimeType: string; fileName: string }): Promise<{ text: string }>;
}

/** Translation provider adapter interface. */
interface TranslationAdapter {
  name: string;
  translate(englishText: string): Promise<{ text: string }>;
}

/** Placeholder adapters return a clear "not implemented" error until M5-M7. */
const NOT_IMPLEMENTED = (kind: string) => ({
  name: kind,
  async run() {
    throw makeProviderError(501, 'not_implemented', `${kind} provider not implemented yet`, false);
  },
});

// ---------------------------------------------------------------------------
// Transcription adapter: Groq Whisper-compatible
// Endpoint: https://api.groq.com/openai/v1/audio/transcriptions
// ---------------------------------------------------------------------------

class GroqTranscriptionAdapter implements TranscriptionAdapter {
  name = 'groq';
  private model = 'whisper-large-v3';

  async transcribe(audio: {
    buffer: Uint8Array;
    mimeType: string;
    fileName: string;
  }): Promise<{ text: string }> {
    const apiKey = Deno.env.get('GROQ_API_KEY');
    if (!apiKey) {
      throw makeProviderError(500, 'missing_credential', 'Groq API key not configured', false);
    }

    const formData = new FormData();
    const blob = new Blob([audio.buffer], { type: audio.mimeType });
    const file = new File([blob], audio.fileName, { type: audio.mimeType });
    formData.append('file', file);
    formData.append('model', this.model);
    formData.append('language', 'en');
    formData.append('response_format', 'json');

    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: formData,
    });

    if (!res.ok) {
      const err = await parseProviderError(res);
      throw mapGroqError(err.status, err.code, err.message, err.retryable);
    }

    const data = (await res.json()) as { text?: string };
    if (!data.text || typeof data.text !== 'string') {
      throw makeProviderError(502, 'invalid_response', 'Groq transcription returned no text', false);
    }
    return { text: data.text.trim() };
  }
}

function mapGroqError(status: number, code: string, message: string, retryable: boolean): ProviderError {
  // Authentication / invalid request errors are never retried.
  if (status === 401 || status === 403) {
    return makeProviderError(status, 'auth_error', 'Groq authentication failed. Check API key.', false);
  }
  if (status === 400) {
    return makeProviderError(status, 'invalid_request', message || 'Groq rejected the request.', false);
  }
  if (status === 429) {
    return makeProviderError(status, 'rate_limited', 'Groq rate limit exceeded.', true);
  }
  if (status >= 500) {
    return makeProviderError(status, 'temporary_failure', 'Groq service temporarily unavailable.', true);
  }
  return makeProviderError(status, code, message || 'Groq transcription failed.', retryable);
}

// ---------------------------------------------------------------------------
// Translation adapter: OpenRouter-compatible
// Endpoint: https://openrouter.ai/api/v1/chat/completions
// Produces natural conversational Telugu written in English letters (Roman Telugu).
// ---------------------------------------------------------------------------

const ROMAN_TELUGU_SYSTEM_PROMPT = `You translate English into natural, conversational Telugu written ONLY in English letters (Roman Telugu / Telugu romanization).

Rules:
- Communicate the original meaning naturally. Do NOT do rigid word-for-word translation.
- Write Telugu using English letters only. Never use Telugu script.
- Preserve names, numbers and important details exactly.
- Use everyday conversational phrasing a Telugu speaker would actually use.
- Handle short and long sentences; keep tone informal and natural.
- If the input is empty or meaningless, return an empty string.
- Output ONLY the Roman Telugu translation, with no explanation, no labels, no quotation marks.`;

class OpenRouterTranslationAdapter implements TranslationAdapter {
  name = 'openrouter';
  private model: string;

  constructor(model = 'meta-llama/llama-3.1-8b-instruct:free') {
    this.model = model;
  }

  async translate(englishText: string): Promise<{ text: string }> {
    if (!englishText || !englishText.trim()) {
      return { text: '' };
    }

    const apiKey = Deno.env.get('OPENROUTER_API_KEY');
    if (!apiKey) {
      throw makeProviderError(500, 'missing_credential', 'OpenRouter API key not configured', false);
    }

    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com/voice-to-telugu',
        'X-Title': 'Voice to Telugu',
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: ROMAN_TELUGU_SYSTEM_PROMPT },
          { role: 'user', content: englishText.trim() },
        ],
        temperature: 0.4,
        max_tokens: 600,
      }),
    });

    if (!res.ok) {
      const err = await parseProviderError(res);
      throw mapOpenRouterError(err.status, err.code, err.message, err.retryable);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (content === undefined || content === null) {
      throw makeProviderError(502, 'invalid_response', 'OpenRouter returned no translation', false);
    }
    return { text: content.trim() };
  }
}

function mapOpenRouterError(status: number, code: string, message: string, retryable: boolean): ProviderError {
  if (status === 401 || status === 403) {
    return makeProviderError(status, 'auth_error', 'OpenRouter authentication failed. Check API key.', false);
  }
  if (status === 400) {
    return makeProviderError(status, 'invalid_request', message || 'OpenRouter rejected the request.', false);
  }
  if (status === 429) {
    return makeProviderError(status, 'rate_limited', 'OpenRouter rate limit exceeded.', true);
  }
  if (status >= 500) {
    return makeProviderError(status, 'temporary_failure', 'OpenRouter service temporarily unavailable.', true);
  }
  return makeProviderError(status, code, message || 'OpenRouter translation failed.', retryable);
}

// ---------------------------------------------------------------------------
// Provider routing and failover (M7)
// ---------------------------------------------------------------------------

const DEFAULT_COOLDOWN_MS = 60_000; // 1 minute cooldown after a temporary failure
const MAX_ATTEMPTS = 2; // primary + one fallback; never retry indefinitely

interface Route {
  name: string;
  provider: string; // 'groq' | 'openrouter'
  model?: string;
  adapter: TranscriptionAdapter | TranslationAdapter;
  cooldownUntil: number;
  consecutiveFailures: number;
}

function nowMs(): number {
  return Date.now();
}

function inCooldown(route: Route): boolean {
  return route.cooldownUntil > nowMs();
}

function recordFailure(route: Route, err: ProviderError, cooldownMs: number = DEFAULT_COOLDOWN_MS): void {
  route.consecutiveFailures += 1;
  // Only temporary failures trigger a cooldown. Auth / invalid-request errors
  // mark the route as failed but do not cooldown, so failover can still try a
  // different route if one is configured.
  if (err.retryable || err.status === 429 || err.status >= 500) {
    route.cooldownUntil = nowMs() + cooldownMs;
  }
}

function recordSuccess(route: Route): void {
  route.consecutiveFailures = 0;
  route.cooldownUntil = 0;
}

class ProviderRouter {
  private routes: Route[];

  constructor(routes: Route[]) {
    this.routes = routes;
  }

  /** Pick the first available route not in cooldown, preferring earlier (primary) routes. */
  selectRoute(): Route | null {
    const available = this.routes.filter((r) => !inCooldown(r));
    if (available.length === 0) return null;
    // Prefer the route with the fewest consecutive failures among available,
    # keeping primary order as the tie-breaker.
    return available.sort((a, b) => a.consecutiveFailures - b.consecutiveFailures)[0];
  }

  /**
   * Execute an operation across routes with failover.
   * `invoke(route)` calls the adapter and returns its result.
   * Returns { result, route } on success.
   * On a non-retryable error from the last route, throws that error.
   * On a retryable error from all routes, throws the last error.
   */
  async executeWithFailover(invoke: (route: Route) => Promise<unknown>): Promise<{ result: unknown; route: Route }> {
    let lastErr: unknown = null;
    let attempts = 0;

    while (attempts < MAX_ATTEMPTS) {
      const route = this.selectRoute();
      if (!route) {
        throw lastErr ?? makeProviderError(503, 'no_available_route', 'No provider route available (all in cooldown).', true);
      }

      attempts += 1;
      try {
        const result = await invoke(route);
        recordSuccess(route);
        return { result, route };
      } catch (err) {
        lastErr = err;
        const providerErr = err as ProviderError;
        recordFailure(route, providerErr);

        // Non-retryable errors (auth, invalid request) should not be retried on
        // the same route. If there is another route, failover to it; otherwise throw.
        if (!providerErr.retryable && providerErr.status !== 429 && providerErr.status < 500) {
          const hasAnother = this.routes.some((r) => r !== route && !inCooldown(r));
          if (!hasAnother) throw err;
        }
        // Otherwise continue loop to try next available route.
      }
    }

    throw lastErr ?? makeProviderError(503, 'failover_exhausted', 'All provider routes failed.', true);
  }
}

// Build transcription routes from env (JSON) or defaults.
function buildTranscriptionRoutes(): Route[] {
  const envRoutes = Deno.env.get('TRANSCRIPTION_ROUTES');
  if (envRoutes) {
    try {
      const parsed = JSON.parse(envRoutes) as Array<{ name: string; model: string }>;
      return parsed.map((r) => ({
        name: r.name,
        provider: 'groq',
        model: r.model,
        adapter: new GroqTranscriptionAdapter(),
        cooldownUntil: 0,
        consecutiveFailures: 0,
      }));
    } catch {
      // fall through to defaults
    }
  }
  return [
    {
      name: 'groq-whisper-large-v3',
      provider: 'groq',
      model: 'whisper-large-v3',
      adapter: new GroqTranscriptionAdapter(),
      cooldownUntil: 0,
      consecutiveFailures: 0,
    },
    {
      name: 'groq-whisper-large-v3-turbo',
      provider: 'groq',
      model: 'whisper-large-v3-turbo',
      adapter: new GroqTranscriptionAdapter(),
      cooldownUntil: 0,
      consecutiveFailures: 0,
    },
  ];
}

// Build translation routes from env (JSON) or defaults.
function buildTranslationRoutes(): Route[] {
  const envRoutes = Deno.env.get('TRANSLATION_ROUTES');
  if (envRoutes) {
    try {
      const parsed = JSON.parse(envRoutes) as Array<{ name: string; model: string }>;
      return parsed.map((r) => ({
        name: r.name,
        provider: 'openrouter',
        model: r.model,
        adapter: new OpenRouterTranslationAdapter(r.model),
        cooldownUntil: 0,
        consecutiveFailures: 0,
      }));
    } catch {
      // fall through to defaults
    }
  }
  return [
    {
      name: 'openrouter-llama-3.1-8b',
      provider: 'openrouter',
      model: 'meta-llama/llama-3.1-8b-instruct:free',
      adapter: new OpenRouterTranslationAdapter(),
      cooldownUntil: 0,
      consecutiveFailures: 0,
    },
    {
      name: 'openrouter-fallback',
      provider: 'openrouter',
      model: 'meta-llama/llama-3.1-70b-instruct',
      adapter: new OpenRouterTranslationAdapter('meta-llama/llama-3.1-70b-instruct'),
      cooldownUntil: 0,
      consecutiveFailures: 0,
    },
  ];
]


// Helpers
// ---------------------------------------------------------------------------

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json', ...headers },
    status,
  });
}

function jsonError(message: string, status: number, code = 'error') {
  return json({ error: message, code }, status);
}

function makeProviderError(status: number, code: string, message: string, retryable: boolean): ProviderError {
  return { status, code, message, retryable };
}

/** Parse a provider error response into a ProviderError. Never logs body content. */
async function parseProviderError(res: Response): Promise<ProviderError> {
  let body: { error?: { message?: string; type?: string; code?: string } } | string = {};
  try {
    body = (await res.json()) as { error?: { message?: string; type?: string; code?: string } };
  } catch {
    body = await res.text().catch(() => '');
  }

  const errObj = (body && typeof body === 'object' && !Array.isArray(body) && 'error' in body)
    ? (body as { error?: { message?: string; type?: string; code?: string } }).error
    : undefined;

  const message = errObj?.message || (typeof body === 'string' ? body : '') || res.statusText;
  const code = errObj?.code || errObj?.type || 'provider_error';

  return {
    status: res.status,
    code,
    message,
    retryable: res.status === 429 || res.status >= 500,
  };
}

function isRetryableProviderError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'retryable' in err) {
    return Boolean((err as ProviderError).retryable);
  }
  return false;
}

// Generate a non-sensitive request id for tracing (never log audio content).
function requestId(): string {
  return crypto.randomUUID();
}

function logInfo(reqId: string, message: string, meta?: Record<string, unknown>) {
  // Never log audio content or sensitive request data.
  console.log(JSON.stringify({ level: 'info', reqId, message, ...meta }));
}

function logError(reqId: string, message: string, meta?: Record<string, unknown>) {
  console.error(JSON.stringify({ level: 'error', reqId, message, ...meta }));
}

// Parse multipart/form-data and extract the 'audio' file.
async function parseAudioFile(req: Request): Promise<File> {
  const contentType = req.headers.get('content-type') || '';
  const boundaryMatch = contentType.match(/boundary=([^\s;]+)/);
  if (!boundaryMatch) {
    throw makeProviderError(400, 'invalid_request', 'Missing multipart boundary', false);
  }

  const boundary = boundaryMatch[1];
  const body = await req.arrayBuffer();
  const chunks = parseMultipart(new Uint8Array(body), boundary);

  const audioChunk = chunks.find((c) => c.name === 'audio');
  if (!audioChunk) {
    throw makeProviderError(400, 'invalid_request', 'No audio file part named "audio"', false);
  }

  return new File([audioChunk.data], audioChunk.fileName || 'audio.webm', {
    type: audioChunk.mimeType || 'application/octet-stream',
    lastModified: Date.now(),
  });
}

interface MultipartPart {
  name: string;
  fileName: string;
  mimeType: string;
  data: Uint8Array;
}

function parseMultipart(data: Uint8Array, boundary: string): MultipartPart[] {
  const boundaryBytes = new TextEncoder().encode(`--${boundary}`);
  const parts: MultipartPart[] = [];
  let idx = 0;

  while (idx < data.length) {
    const start = indexOf(data, boundaryBytes, idx);
    if (start === -1) break;
    idx = start + boundaryBytes.length;

    // Skip CRLF after boundary.
    if (data[idx] === 0x0d && data[idx + 1] === 0x0a) idx += 2;

    const headerEnd = indexOf(data, new TextEncoder().encode('\r\n\r\n'), idx);
    if (headerEnd === -1) break;

    const headerText = new TextDecoder().decode(data.slice(idx, headerEnd));
    idx = headerEnd + 4;

    const nameMatch = headerText.match(/name="([^"]+)"/);
    const fileNameMatch = headerText.match(/filename="([^"]*)"/);
    const mimeMatch = headerText.match(/Content-Type:\s*([^\r]+)/);

    const partStart = idx;
    const nextBoundary = indexOf(data, boundaryBytes, idx);
    if (nextBoundary === -1) break;

    // Skip trailing CRLF before next boundary.
    let partEnd = nextBoundary;
    if (data[partEnd - 2] === 0x0d && data[partEnd - 1] === 0x0a) partEnd -= 2;

    parts.push({
      name: nameMatch ? nameMatch[1] : '',
      fileName: fileNameMatch ? fileNameMatch[1] : '',
      mimeType: mimeMatch ? mimeMatch[1].trim() : '',
      data: data.slice(partStart, partEnd),
    });

    idx = nextBoundary + boundaryBytes.length;
    if (idx + 2 <= data.length && data[idx] === 0x2d && data[idx + 1] === 0x2d) break;
  }

  return parts;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  if (from < 0) from = 0;
  for (let i = from; i <= haystack.length - needle.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) { match = false; break; }
    }
    if (match) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

serve(async (req: Request) => {
  const reqId = requestId();
  const startTime = Date.now();

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    logInfo(reqId, 'Method not allowed', { method: req.method });
    return jsonError('Method not allowed', 405, 'method_not_allowed');
  }

  let audio: File | null = null;
  let englishTextOnly: string | null = null;

  const contentType = req.headers.get('content-type') || '';

  // Translate-only path (JSON body). Used for retrying translation without
  // re-uploading audio. The frontend retains the English transcript in memory.
  if (contentType.includes('application/json')) {
    try {
      const body = (await req.json()) as { english_text?: string };
      englishTextOnly = (body.english_text || '').trim();
      if (!englishTextOnly) {
        return jsonError('english_text is required', 400, 'invalid_request');
      }
      logInfo(reqId, 'Translate-only request received', { charCount: englishTextOnly.length });
    } catch {
      return jsonError('Invalid JSON body', 400, 'invalid_request');
    }
  } else {
    try {
      audio = await parseAudioFile(req);
      logInfo(reqId, 'Audio received', {
        size: audio.size,
        type: audio.type,
      });

      // M4: server-side audio validation (type, size, best-effort duration).
      const validation = validateAudio(audio);
      if (!validation.valid) {
        logInfo(reqId, 'Audio validation failed', { error: validation.error });
        return jsonError(validation.error, 400, 'invalid_audio');
      }
      logInfo(reqId, 'Audio validation passed', {
        estimatedDurationSeconds: validation.estimatedDurationSeconds,
      });
    } catch (err) {
      logError(reqId, 'Failed to parse audio', { error: (err as Error).message });
      const providerErr = err as ProviderError;
      return jsonError(providerErr.message || 'Invalid audio upload', providerErr.status || 400, providerErr.code || 'invalid_request');
    }
  }

  try {
    // M5/M7: transcription via provider router with failover.
    let englishText: string;
    let transcriptionRoute: Route | null = null;

    if (englishTextOnly) {
      englishText = englishTextOnly;
    } else {
      const transcriptionRouter = new ProviderRouter(buildTranscriptionRoutes());
      const arrayBuffer = await audio!.arrayBuffer();
      const buffer = new Uint8Array(arrayBuffer);

      const audioPayload = {
        buffer,
        mimeType: audio!.type || 'audio/webm',
        fileName: audio!.name || 'audio.webm',
      };

      const transcriptionResult = await transcriptionRouter.executeWithFailover((route) =>
        (route.adapter as TranscriptionAdapter).transcribe(audioPayload),
      );

      const transcription = transcriptionResult.result as { text: string };
      transcriptionRoute = transcriptionResult.route as Route;
      englishText = transcription.text;

      logInfo(reqId, 'Transcription complete', {
        provider: transcriptionRoute.provider,
        route: transcriptionRoute.name,
        model: transcriptionRoute.model,
        charCount: englishText.length,
      });
    }

    // M6/M7: translation via provider router with failover.
    // If translation fails, preserve the English transcript and signal failure
    // so the frontend can offer a retry without re-uploading audio.
    let romanTeluguText = '';
    let translationProvider = 'openrouter';
    let translationRouteUsed: string | null = null;
    let translationError: string | null = null;

    if (englishText.trim()) {
      const translationRouter = new ProviderRouter(buildTranslationRoutes());
      try {
        const translationResult = await translationRouter.executeWithFailover((route) =>
          (route.adapter as TranslationAdapter).translate(englishText),
        );
        const translation = translationResult.result as { text: string };
        const translationRoute = translationResult.route as Route;
        romanTeluguText = translation.text;
        translationProvider = translationRoute.provider;
        translationRouteUsed = translationRoute.name;
        logInfo(reqId, 'Translation complete', {
          provider: translationRoute.provider,
          route: translationRoute.name,
          model: translationRoute.model,
          charCount: romanTeluguText.length,
        });
      } catch (err) {
        translationError = (err as Error).message;
        logError(reqId, 'Translation failed; preserving English transcript', {
          error: translationError,
        });
      }
    }

    // M10: Optional history write. Only when Supabase credentials are configured.
    // History is opt-in; auth/retention rules must be decided before enabling
    // for real users. Never store audio. A failed history write must not break
    // the response returned to the user.
    try {
      const supabaseUrl = Deno.env.get('SUPABASE_URL');
      const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
      const historyEnabled = Deno.env.get('ENABLE_TRANSLATION_HISTORY') === 'true';
      if (historyEnabled && supabaseUrl && serviceRoleKey && englishText.trim()) {
        const supabase = createClient(supabaseUrl, serviceRoleKey);
        await supabase.from('translation_history').insert([
          {
            english_text: englishText,
            roman_telugu_text: romanTeluguText || null,
            transcription_provider: transcriptionRoute
              ? `${transcriptionRoute.provider}:${transcriptionRoute.name}`
              : 'none (translate-only)',
            translation_provider: translationError ? 'failed' : `${translationProvider}:${translationRouteUsed || 'none'}`,
          },
        ]);
      }
    } catch (err) {
      // History is best-effort; never surface history errors to the user.
      logError(reqId, 'History write skipped', { error: (err as Error).message });
    }

    return json({
      english_text: englishText,
      roman_telugu_text: romanTeluguText,
      transcription_provider: transcriptionRoute ? `${transcriptionRoute.provider}:${transcriptionRoute.name}` : 'none (translate-only)',
      translation_provider: translationError ? 'failed' : `${translationProvider}:${translationRouteUsed || 'none'}`,
      translation_error: translationError || undefined,
    } as TranslationResult & { translation_error?: string });
  } catch (err) {
    logError(reqId, 'Processing failed', { error: (err as Error).message });
    const providerErr = err as ProviderError;
    return jsonError(
      providerErr.message || 'Internal server error',
      providerErr.status || 500,
      providerErr.code || 'internal_error',
    );
  } finally {
    // Audio held only in `audio` variable; no disk writes. GC reclaims it.
    audio = null;
    logInfo(reqId, 'Request complete', { durationMs: Date.now() - startTime });
  }
});
