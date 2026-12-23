describe('Frontend foundation', () => {
  let VoiceToTelugu;

  beforeEach(() => {
    jest.resetModules();
    document.body.innerHTML = `
      <button id="recordBtn" type="button" aria-pressed="false">
        <span id="recordIcon">&#9203;</span>
        <span id="recordLabel">Record</span>
      </button>
      <input type="file" id="fileInput" accept="audio/*" />
      <button id="processBtn" type="button" disabled>Process audio</button>
      <span id="statusText">Idle</span>
      <div id="progressBar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>
      <section class="results-section" hidden>
        <textarea id="englishText"></textarea>
        <textarea id="teluguText"></textarea>
        <button type="button" class="btn-copy" data-target="englishText">Copy English</button>
        <button type="button" class="btn-copy" data-target="teluguText">Copy Telugu</button>
        <button type="button" id="downloadBtn">Download text (.txt)</button>
        <button type="button" id="retryBtn" style="display:none;">Retry translation</button>
      </section>
      <section class="error-section" hidden>
        <div id="errorMessage" role="alert"></div>
        <button type="button" id="dismissError">Dismiss</button>
      </section>
      <script src="app.js" data-edge-function-url="https://example.supabase.co/functions/v1/transcribe-and-translate" data-turnstile-site-key="0x4AAAAAAGtestProductionSiteKey"></script>
    `;
    // app.js must load after the DOM exists (it queries elements at module load).
    VoiceToTelugu = require('../app.js').default || window.VoiceToTelugu;
  });

  test('DOM elements exist', () => {
    expect(document.getElementById('recordBtn')).not.toBeNull();
    expect(document.getElementById('fileInput')).not.toBeNull();
    expect(document.getElementById('englishText')).not.toBeNull();
    expect(document.getElementById('teluguText')).not.toBeNull();
    expect(document.getElementById('processBtn')).not.toBeNull();
  });

  test('CONFIG defines limits', () => {
    const { CONFIG } = window.VoiceToTelugu;
    expect(CONFIG.maxFileSizeBytes).toBe(10 * 1024 * 1024);
    expect(CONFIG.maxDurationSeconds).toBe(300);
    expect(Array.isArray(CONFIG.allowedTypes)).toBe(true);
    expect(CONFIG.allowedTypes).toContain('audio/webm');
    expect(CONFIG.allowedTypes).toContain('audio/mp3');
  });

  test('validateFile rejects unsupported type', () => {
    const { validateFile } = window.VoiceToTelugu;
    const bad = new File(['x'], 'song.txt', { type: 'text/plain' });
    expect(validateFile(bad).valid).toBe(false);
  });

  test('validateFile rejects oversize file', () => {
    const { validateFile } = window.VoiceToTelugu;
    const big = new ArrayBuffer((11 * 1024 * 1024) + 1);
    const file = new File([big], 'big.webm', { type: 'audio/webm' });
    expect(validateFile(file).valid).toBe(false);
  });

  test('setResults populates textareas and shows results', () => {
    const { setResults, showResults } = window.VoiceToTelugu;
    setResults('hello world', 'namaskaram');
    expect(document.getElementById('englishText').value).toBe('hello world');
    expect(document.getElementById('teluguText').value).toBe('namaskaram');
    expect(document.querySelector('.results-section').hidden).toBe(false);
  });

  test('showError displays message; hideError clears it', () => {
    const { showError, hideError } = window.VoiceToTelugu;
    showError('Something went wrong');
    expect(document.getElementById('errorMessage').textContent).toBe('Something went wrong');
    expect(document.querySelector('.error-section').hidden).toBe(false);
    hideError();
    expect(document.querySelector('.error-section').hidden).toBe(true);
  });
});
