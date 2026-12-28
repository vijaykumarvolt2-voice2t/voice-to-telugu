describe('Cloudflare Turnstile integration', () => {
  const SITE_KEY = '0x4AAAAAAGtestProductionSiteKey';
  const EDGE_FUNCTION_URL = 'https://example.supabase.co/functions/v1/transcribe-and-translate';

  let fetchMock;
  let turnstile;
  let rendered;
  let executed;
  let resets;
  let removed;
  let realAudio;
  let realCreateObjectURL;
  let realRevokeObjectURL;

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  function setupDOM() {
    document.body.innerHTML = `
      <button id="recordBtn" type="button" aria-pressed="false">
        <span id="recordIcon">&#9203;</span>
        <span id="recordLabel">Record</span>
      </button>
      <input type="file" id="fileInput" accept="audio/*" />
      <button id="processBtn" type="button" disabled>Process audio</button>
      <span id="statusText">Idle</span>
      <div id="recordingTimer">00:00</div>
      <span id="recordingStatus">Idle</span>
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
      <script src="app.js" data-edge-function-url="${EDGE_FUNCTION_URL}" data-turnstile-site-key="${SITE_KEY}"></script>
    `;
  }

  function createTurnstileMock() {
    rendered = [];
    executed = [];
    resets = [];
    removed = [];
    let nextId = 0;

    turnstile = {
      render: jest.fn((containerId, options) => {
        const id = `widget-${++nextId}`;
        rendered.push({ id, containerId, options });
        return id;
      }),
      execute: jest.fn((widgetId) => {
        executed.push(widgetId);
        // The token must come from the callback, not from this promise.
        return Promise.resolve(undefined);
      }),
      reset: jest.fn((widgetId) => {
        resets.push(widgetId);
      }),
      remove: jest.fn((widgetId) => {
        removed.push(widgetId);
      }),
    };
    window.turnstile = turnstile;
  }

  function latestRender() {
    return rendered[rendered.length - 1];
  }

  function latestOptions() {
    return latestRender().options;
  }

  function selectAudioFile() {
    const fileInput = document.getElementById('fileInput');
    const file = new File(['fake-audio-bytes'], 'recording.webm', { type: 'audio/webm' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new Event('change', { bubbles: false }));
  }

  async function loadAudio() {
    selectAudioFile();
    // The async change handler awaits duration detection before enabling the
    // process button; let those microtasks/timers settle.
    await flush();
    await flush();
  }

  function okResponse(data) {
    return { ok: true, status: 200, json: () => Promise.resolve(data), text: () => Promise.resolve('') };
  }

  function errorResponse(status, body) {
    return { ok: false, status, json: () => Promise.resolve(body), text: () => Promise.resolve('') };
  }

  function startVerification() {
    document.getElementById('processBtn').click();
    return flush().then(() => flush());
  }

  function submitToken(token) {
    latestOptions().callback(token);
    return flush();
  }

  beforeEach(() => {
    jest.resetModules();
    setupDOM();
    createTurnstileMock();

    fetchMock = jest.fn(() => Promise.resolve(okResponse({ english_text: 'hello world transcript', roman_telugu_text: 'namaskaram' })));
    global.fetch = fetchMock;

    // jsdom has no media engine; make duration detection resolve quickly.
    realAudio = global.Audio;
    realCreateObjectURL = global.URL.createObjectURL;
    realRevokeObjectURL = global.URL.revokeObjectURL;
    global.Audio = class {
      addEventListener(type, cb) {
        if (type === 'loadedmetadata') {
          cb();
        }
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

  test('renders the widget with execution=execute and callbacks, and sends the callback token', async () => {
    await loadAudio();
    await startVerification();

    expect(rendered).toHaveLength(1);
    const options = latestOptions();
    expect(options.execution).toBe('execute');
    expect(typeof options.callback).toBe('function');
    expect(typeof options['error-callback']).toBe('function');
    expect(typeof options['expired-callback']).toBe('function');
    expect(typeof options['timeout-callback']).toBe('function');
    expect(executed).toEqual([rendered[0].id]);

    // execute() did not resolve a token, so nothing may be sent yet.
    expect(fetchMock).not.toHaveBeenCalled();

    await submitToken('fresh-token-1');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe(EDGE_FUNCTION_URL);
    const body = opts.body;
    expect(body.get('turnstile_token')).toBe('fresh-token-1');
    expect(body.get('audio')).toBeTruthy();
    expect(body.get('audio').size).toBeGreaterThan(0);
    expect(document.getElementById('recordingStatus').textContent).toBe('Complete');

    // The consumed widget is reset/removed so it cannot be reused.
    expect(turnstile.reset).toHaveBeenCalled();
    expect(turnstile.remove).toHaveBeenCalled();
  });

  test('turnstile.render receives an HTMLElement or valid # selector, not a bare ID', async () => {
    await loadAudio();
    await startVerification();

    const containerId = latestRender().containerId;
    const isElement = containerId instanceof window.HTMLElement;
    const isSelector = typeof containerId === 'string' && containerId.startsWith('#');
    expect(isElement || isSelector).toBe(true);
    expect(typeof containerId === 'string' && !containerId.startsWith('#')).toBe(false);
  });

  test('does not treat a token returned by execute() as the verification token', async () => {
    turnstile.execute.mockImplementation((widgetId) => {
      executed.push(widgetId);
      return Promise.resolve('token-returned-by-execute');
    });

    await loadAudio();
    await startVerification();

    expect(executed).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();

    // Settle the pending request through the documented timeout callback.
    latestOptions()['timeout-callback']();
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/verification/i);
  });

  test('rejects safely when execute() fails', async () => {
    turnstile.execute.mockRejectedValueOnce(new Error('execution rejected'));

    await loadAudio();
    await startVerification();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/verification/i);
  });

  test('rejects and sends nothing when the error callback fires', async () => {
    await loadAudio();
    await startVerification();

    latestOptions()['error-callback']('invalid-domain');
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/verification/i);
    expect(document.getElementById('errorMessage').textContent).toContain('invalid-domain');
    expect(document.getElementById('errorMessage').textContent).toContain('site key allows the domain');
    expect(document.getElementById('recordingStatus').textContent).toBe('Idle');
  });

  test('rejects and sends nothing when the expired callback fires', async () => {
    await loadAudio();
    await startVerification();

    latestOptions()['expired-callback']();
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/verification/i);
  });

  test('rejects and sends nothing when the timeout callback fires', async () => {
    await loadAudio();
    await startVerification();

    latestOptions()['timeout-callback']();
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/verification/i);
  });

  test('uses a fresh widget/token on retry and ignores a stale callback', async () => {
    await loadAudio();
    await startVerification();

    const first = latestOptions();
    await submitToken('token-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].body.get('turnstile_token')).toBe('token-1');

    // Second request (retry with the same audio).
    document.getElementById('processBtn').click();
    await flush();

    expect(rendered).toHaveLength(2);
    const second = latestOptions();
    expect(second).not.toBe(first);
    expect(second.execution).toBe('execute');
    expect(executed).toEqual([rendered[0].id, rendered[1].id]);
    expect(resets).toContain(rendered[0].id);
    expect(removed).toContain(rendered[0].id);

    // A callback from the previous challenge must not resolve the new request.
    first.callback('stale-token');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await submitToken('token-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].body.get('turnstile_token')).toBe('token-2');
  });

  test('translation retry sends a fresh token in the JSON request', async () => {
    await loadAudio();
    await startVerification();
    await submitToken('audio-token-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    document.getElementById('englishText').value = 'hello world';
    document.getElementById('retryBtn').click();
    await flush();

    expect(rendered).toHaveLength(2);
    const second = latestOptions();
    expect(second.execution).toBe('execute');
    await submitToken('retry-token-2');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryOpts = fetchMock.mock.calls[1][1];
    expect(retryOpts.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(retryOpts.body);
    expect(body.english_text).toBe('hello world');
    expect(body.turnstile_token).toBe('retry-token-2');
  });

  test('obtains a fresh token after a 401 verification failure', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(401, { error: 'Verification failed.', code: 'turnstile_invalid' }));

    await loadAudio();
    await startVerification();
    await submitToken('token-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].body.get('turnstile_token')).toBe('token-1');
    expect(document.getElementById('errorMessage').textContent).toMatch(/verification failed/i);
    expect(document.getElementById('recordingStatus').textContent).toBe('Idle');

    document.getElementById('processBtn').click();
    await flush();

    expect(rendered).toHaveLength(2);
    const second = latestOptions();
    expect(second.execution).toBe('execute');
    await submitToken('token-2');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].body.get('turnstile_token')).toBe('token-2');
    expect(document.querySelector('.results-section').hidden).toBe(false);
    expect(document.getElementById('recordingStatus').textContent).toBe('Complete');
  });

  test('prevents duplicate submissions while verification is pending', async () => {
    await loadAudio();
    await startVerification();

    expect(rendered).toHaveLength(1);
    expect(executed).toHaveLength(1);

    // Simulate a second click even though the button is disabled while
    // processing; the handler must reject it without a new challenge/request.
    document.getElementById('processBtn').disabled = false;
    document.getElementById('processBtn').dispatchEvent(new Event('click', { bubbles: true }));
    await flush();

    expect(rendered).toHaveLength(1);
    expect(executed).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();

    await submitToken('duplicate-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].body.get('turnstile_token')).toBe('duplicate-token');
  });

  test('never renders tokens or the site key in error text or the document', async () => {
    await loadAudio();
    await startVerification();
    await submitToken('secret-token-value');

    const errorMessage = document.getElementById('errorMessage').textContent;
    expect(errorMessage).not.toContain(SITE_KEY);
    expect(errorMessage).not.toContain('secret-token-value');
    expect(document.body.textContent).not.toContain('secret-token-value');
    expect(document.body.textContent).not.toContain(SITE_KEY);
  });

  test('logs backend diagnostics in development with only status and generic code', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    process.env.NODE_ENV = 'test';
    try {
      fetchMock.mockResolvedValueOnce(errorResponse(500, { error: 'main-secret-detail', code: 'server_error' }));

      await loadAudio();
      await startVerification();
      await submitToken('main-token-1');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith('[turnstile] backend error', { status: 500, code: 'unknown_backend_error' });
      const logged = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).not.toContain('main-secret-detail');
      expect(logged).not.toContain('main-token-1');
      expect(document.getElementById('errorMessage').textContent).toContain('Backend error (500)');
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      logSpy.mockRestore();
    }
  });

  test('logs translation retry backend diagnostics in development with safe fields', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    process.env.NODE_ENV = 'test';
    try {
      fetchMock
        .mockResolvedValueOnce(okResponse({ english_text: 'hello world transcript', roman_telugu_text: 'namaskaram' }))
        .mockResolvedValueOnce(errorResponse(500, { error: 'retry-secret-detail', code: 'server_error' }));

      await loadAudio();
      await startVerification();
      await submitToken('audio-token-1');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      document.getElementById('englishText').value = 'hello world';
      document.getElementById('retryBtn').click();
      await flush();
      latestOptions().callback('retry-token-2');
      await flush();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(logSpy).toHaveBeenCalledWith('[turnstile] backend error', { status: 500, code: 'unknown_backend_error' });
      const logged = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).not.toContain('retry-secret-detail');
      expect(logged).not.toContain('audio-token-1');
      expect(document.getElementById('errorMessage').textContent).toContain('Translation retry failed (500)');
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      logSpy.mockRestore();
    }
  });

  test('suppresses backend diagnostics in production for the main request path', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    process.env.NODE_ENV = 'production';
    try {
      fetchMock.mockResolvedValueOnce(errorResponse(500, { error: 'server boom', code: 'server_error' }));

      await loadAudio();
      await startVerification();
      await submitToken('main-token-1');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(logSpy).not.toHaveBeenCalledWith('[turnstile] backend error', expect.anything());
      expect(document.getElementById('errorMessage').textContent).toContain('Backend error (500): server boom');
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      logSpy.mockRestore();
    }
  });

  test('suppresses backend diagnostics in production for the translation retry path', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    process.env.NODE_ENV = 'production';
    try {
      fetchMock
        .mockResolvedValueOnce(okResponse({ english_text: 'hello world transcript', roman_telugu_text: 'namaskaram' }))
        .mockResolvedValueOnce(errorResponse(500, { error: 'retry server boom', code: 'server_error' }));

      await loadAudio();
      await startVerification();
      await submitToken('audio-token-1');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      document.getElementById('englishText').value = 'hello world';
      document.getElementById('retryBtn').click();
      await flush();
      latestOptions().callback('retry-token-2');
      await flush();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(logSpy).not.toHaveBeenCalledWith('[turnstile] backend error', expect.anything());
      expect(document.getElementById('errorMessage').textContent).toContain('Translation retry failed (500): retry server boom');
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      logSpy.mockRestore();
    }
  });
});