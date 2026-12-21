/**
 * Voice to Telugu - Supabase Edge Function scaffold (M2/M3)
 *
 * Entry point: transcribe-and-translate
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

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface TranscribeTranslateRequest {
  // audio is sent as multipart/form-data; handled below
}

interface Result {
  english_text: string;
  roman_telugu_text: string;
  transcription_provider: string;
  translation_provider: string;
}

serve(async (req: Request) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonError('Method not allowed', 405, corsHeaders);
  }

  try {
    // TODO M4/M5/M6/M7: parse multipart audio, validate, transcribe, translate.
    const formData = await req.formData();
    const audio = formData.get('audio') as File | null;

    if (!audio) {
      return jsonError('No audio provided', 400, corsHeaders);
    }

    // Placeholder response until providers are wired (M5-M7).
    return new Response(
      JSON.stringify({
        english_text: '',
        roman_telugu_text: '',
        transcription_provider: 'pending',
        translation_provider: 'pending',
      } as Result),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 },
    );
  } catch (err) {
    console.error('Edge function error:', (err as Error).message);
    return jsonError('Internal server error', 500, corsHeaders);
  }
});

function jsonError(message: string, status: number, headers: Record<string, string>) {
  return new Response(JSON.stringify({ error: message }), {
    headers: { ...headers, 'Content-Type': 'application/json' },
    status,
  });
}
