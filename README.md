# Voice to Telugu

A cloud-first application that converts spoken English into natural, conversational Telugu written using English letters (Roman Telugu).

## Overview

Users record English audio (microphone) or upload an audio file. The application:
1. Transcribes the English audio into an English text transcript.
2. Translates the meaning into natural conversational Telugu written with English letters.
3. Displays both the English transcript and Roman Telugu result.
4. Lets users edit, copy and download the text.

Telugu output always uses English letters — never Telugu script.

## Technology stack

| Component | Technology |
|---|---|
| Frontend | HTML, CSS, JavaScript (hosted on GitHub Pages) |
| Backend | Supabase Edge Functions |
| Database | Supabase PostgreSQL |
| Speech transcription | Whisper-compatible provider (initially Groq) |
| Translation | OpenRouter-compatible model providers |
| Version control | Git and GitHub |

## Audio privacy and storage (core requirement)

- Original audio is never permanently stored.
- Audio is processed temporarily in memory wherever practical.
- Temporary copies (if unavoidable) have strict cleanup and expiry rules.
- Audio files are not saved in the permanent database.
- Audio content and sensitive request data are never logged.
- Text results and necessary metadata only are stored.
- Third-party provider data-retention policies are reviewed; the application cannot control what a provider retains.

## Project structure

```
voice-to-telugu/
  README.md
  .gitignore
  package.json              # frontend scripts (lint, test, serve)
  frontend/
    index.html
    styles.css
    app.js
    tests/
  supabase/
    config.toml
    schema.sql              # translation_history table + RLS policies
    functions/
      transcribe-and-translate/
        index.ts            # main edge function
```

## Development milestones

| Milestone | Work |
|---|---|
| M0 | Project setup and documentation |
| M1 | Frontend foundation |
| M2 | Supabase configuration |
| M3 | Backend Edge Function foundation |
| M4 | Audio input and validation |
| M5 | Transcription provider |
| M6 | Translation provider |
| M7 | Provider routing and failover |
| M8 | Frontend integration |
| M9 | Editing, copying and downloading |
| M10 | Database and optional history |
| M11 | Testing, security and deployment |
| M12 | Future local mode and enhancements |

Each milestone must be tested before moving to the next.

## Security rules

- Provider API keys must never be placed in frontend code.
- Store cloud provider secrets in Supabase Edge Function secrets.
- Use local environment variables for local development.
- Never commit secret files to GitHub.
- Never share service-role keys or database passwords.
- Validate audio type, size and duration on the server.
- Apply appropriate request limits and error handling.
- Configure database permissions and Row Level Security policies.
- Avoid logging sensitive content.

## Local development

1. Clone the repository.
2. Install dependencies: `npm install`
3. Run lint/tests: `npm run lint` / `npm test`
4. Start the local dev server: `npm run serve`
5. Copy `.env.example` to `.env` and fill in Supabase URL/anon key for local Edge Function testing.

## Deployment

1. Push the repository to GitHub.
2. Enable GitHub Pages for the `frontend/` directory (or serve `frontend/index.html` from your host).
3. In Supabase, create the Edge Function:
   `supabase functions deploy transcribe-and-translate`
4. Set Edge Function secrets (never in frontend):
   - `GROQ_API_KEY`
   - `OPENROUTER_API_KEY`
   - `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (only if enabling history)
   - Optionally `ENABLE_TRANSLATION_HISTORY=true` to write translation history.
5. Run `supabase schema.sql` in the Supabase SQL editor to create `translation_history` with RLS.
6. Set the Edge Function URL in `frontend/index.html` (`data-edge-function-url`) or configure it at runtime:
   `https://<project>.supabase.co/functions/v1/transcribe-and-translate`

Review SQL before running it in Supabase. Authentication, history retention and access rules must be decided before enabling history for real users.

## Contributing

Build one milestone at a time. Write and run tests for important functionality before marking a feature complete.
