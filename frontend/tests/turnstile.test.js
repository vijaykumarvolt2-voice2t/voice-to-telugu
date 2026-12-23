describe('Cloudflare Turnstile verification', () => {
  let fetchMock;
  let turnstileMock;
  let realAudio;
  let realCreateObjectURL;
  let realRevokeObjectURL;

  function setupDOM() {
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
  }

  function selectAudioFile() {
    const fileInput = document.getElementById('fileInput');
    const file = new File(['fake-audio-bytes'], 'recording.webm', { type: 'audio/webm' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new Event('change', { bubbles: false }));
  }

  function okResponse(data) {
    return { ok: true, status: 200, json: () => Promise.resolve(data), text: () => Promise.resolve('') };
  }

  function errorResponse(status, body) {
    return { ok: false, status, json: () => Promise.resolve(body), text: () => Promise.resolve('') };
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function loadAudio() {
    selectAudioFile();
    // The process button is enabled asynchronously by updateProcessButtonState.
    await flush();
  }

  beforeEach(() => {
    jest.resetModules();
    setupDOM();

    turnstileMock = {
      render: jest.fn(() => 'widget-1'),
      execute: jest.fn(),
      reset: jest.fn(),
    };
    window.turnstile = turnstileMock;

    fetchMock = jest.fn(() => Promise.resolve(okResponse({ english_text: 'hello world transcript', roman_telugu_text: 'namaskaram' })));
    global.fetch = fetchMock;

    // jsdom has no media engine; make duration detection resolve synchronously.
    realAudio = global.Audio;
    realCreateObjectURL = global.URL.createObjectURL;
    realRevokeObjectURL = global.URL.revokeObjectURL;
    global.Audio = class {
      addEventListener(type, cb) {
        if (type === 'loadedmetadata') cb();
      }
      removeEventListener() {}
    };
    global.URL.createObjectURL = () => 'blob:fake';
    global.URL.revokeObjectURL = () => {};

    require('../app.js');
  });

  afterEach(() => {
    global.Audio = realAudio;
    global.URL.createObjectURL = realCreateObjectURL;
    global.URL.revokeObjectURL = realRevokeObjectURL;
    delete window.turnstile;
    delete global.fetch;
  });

  test('renders the widget with a site key and obtains a token before sending audio', async () => {
    turnstileMock.execute.mockResolvedValue('fresh-turnstile-token');

    await loadAudio();
    document.getElementById('processBtn').click();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, opts] = fetchMock.mock.calls[0];
    const formData = opts.body;
    expect(formData.get('turnstile_token')).toBe('fresh-turnstile-token');
    expect(formData.get('audio')).toBeTruthy();

    expect(turnstileMock.render).toHaveBeenCalledTimes(1);
    const siteKey = turnstileMock.render.mock.calls[0][1].sitekey;
    expect(typeof siteKey).toBe('string');
    expect(siteKey.length).toBeGreaterThan(0);

    expect(turnstileMock.execute).toHaveBeenCalled();
    // The token is invalidated after the request so it cannot be reused.
    expect(turnstileMock.reset).toHaveBeenCalled();
  });

  test('does not send audio when Turnstile returns no token (missing token)', async () => {
    turnstileMock.execute.mockResolvedValue('');

    await loadAudio();
    document.getElementById('processBtn').click();
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toContain('Verification');
    // No site key may appear in the error message.
    expect(document.getElementById('errorMessage').textContent).not.toContain('1x000');
  });

  test('handles Turnstile widget failure without sending audio', async () => {
    turnstileMock.execute.mockRejectedValue(new Error('widget failure'));

    await loadAudio();
    document.getElementById('processBtn').click();
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('.error-section').hidden).toBe(false);
  });

  test('obtains a fresh token after an expired or invalid token (401)', async () => {
    const token1 = 'expired-token-1';
    const token2 = 'fresh-token-2';
    turnstileMock.execute.mockResolvedValueOnce(token1).mockResolvedValueOnce(token2);

    fetchMock
      .mockResolvedValueOnce(errorResponse(401, { error: 'Verification failed.', code: 'turnstile_invalid' }))
      .mockResolvedValue(okResponse({ english_text: 'hello world transcript', roman_telugu_text: 'namaskaram' }));

    await loadAudio();
    document.getElementById('processBtn').click();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].body.get('turnstile_token')).toBe(token1);
    expect(document.getElementById('errorMessage').textContent).toContain('Verification failed or expired');

    // Retry after the error: a fresh token must be obtained and sent.
    document.getElementById('processBtn').click();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].body.get('turnstile_token')).toBe(token2);
    expect(document.querySelector('.results-section').hidden).toBe(false);
    expect(turnstileMock.execute).toHaveBeenCalledTimes(2);
  });

  test('translation retry sends turnstile_token in its JSON request', async () => {
    turnstileMock.execute.mockResolvedValue('retry-token');

    await loadAudio();
    document.getElementById('processBtn').click();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Trigger translation retry without re-uploading audio.
    document.getElementById('englishText').value = 'hello world';
    document.getElementById('retryBtn').click();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, retryOpts] = fetchMock.mock.calls[1];
    expect(retryOpts.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(retryOpts.body);
    expect(body.english_text).toBe('hello world');
    expect(body.turnstile_token).toBe('retry-token');
  });

  test('prevents duplicate submissions while verification is pending', async () => {
    // Resolve the token slowly so a second click lands while pending.
    let resolveToken;
    turnstileMock.execute = jest.fn(() => new Promise((resolve) => { resolveToken = resolve; }));

    await loadAudio();
    document.getElementById('processBtn').click();

    // Click again immediately while the first verification is pending.
    document.getElementById('processBtn').click();

    await flush();
    resolveToken('pending-token');
    await flush();

    // Only one backend request should have been sent.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].body.get('turnstile_token')).toBe('pending-token');
  });
});
