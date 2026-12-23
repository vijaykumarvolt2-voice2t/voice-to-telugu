describe('Recording timer', () => {
  let realMediaDevices;
  let realMediaRecorder;
  let stream;
  let trackStop;
  let recorderInstances;

  function setupDOM() {
    document.body.innerHTML = `
      <button id="recordBtn" type="button" aria-pressed="false">
        <span id="recordIcon">&#9203;</span>
        <span id="recordLabel">Record</span>
      </button>
      <input type="file" id="fileInput" accept="audio/*" />
      <button id="processBtn" type="button" disabled>Process audio</button>
      <span id="statusText">Idle</span>
      <div id="recordingTimer" class="recording-timer" role="timer" aria-live="off">00:00</div>
      <span id="recordingStatus" class="recording-status" role="status" aria-live="polite">Idle</span>
      <div id="progressBar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>
      <section class="results-section" hidden>
        <textarea id="englishText"></textarea>
        <textarea id="teluguText"></textarea>
        <button type="button" id="downloadBtn">Download text (.txt)</button>
        <button type="button" id="retryBtn" style="display:none;">Retry translation</button>
      </section>
      <section class="error-section" hidden>
        <div id="errorMessage" role="alert"></div>
        <button type="button" id="dismissError">Dismiss</button>
      </section>
      <div id="turnstile-widget"></div>
      <script src="app.js" data-edge-function-url="https://example.supabase.co/functions/v1/transcribe-and-translate" data-turnstile-site-key="0x4AAAAAAGtestProductionSiteKey"></script>
    `;
  }

  function installMediaRecorder({ startThrows = false, constructorThrows = false, stopThrows = false } = {}) {
    recorderInstances = [];

    window.MediaRecorder = class MockMediaRecorder {
      constructor(stream) {
        if (constructorThrows) {
          throw new Error('MediaRecorder unavailable');
        }
        this.stream = stream;
        this.state = 'inactive';
        this.start = jest.fn(() => {
          if (startThrows) {
            throw new Error('start failed');
          }
          this.state = 'recording';
          if (this.ondataavailable) {
            this.ondataavailable({ data: new Blob(['audio-data'], { type: 'audio/webm' }) });
          }
        });
        this.stop = jest.fn(() => {
          if (stopThrows) {
            throw new Error('stop failed');
          }
          if (this.state !== 'recording') {
            return;
          }
          this.state = 'inactive';
          if (this.onstop) {
            this.onstop();
          }
        });
        recorderInstances.push(this);
      }
    };
  }

  async function advance(ms = 0) {
    await jest.advanceTimersByTimeAsync(ms);
  }

  function startRecording() {
    document.getElementById('recordBtn').click();
    return advance(0);
  }

  function timerText() {
    return document.getElementById('recordingTimer').textContent;
  }

  function statusText() {
    return document.getElementById('statusText').textContent;
  }

  function recordingStatus() {
    return document.getElementById('recordingStatus').textContent;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.resetModules();

    realMediaDevices = navigator.mediaDevices;
    realMediaRecorder = window.MediaRecorder;

    trackStop = jest.fn();
    stream = {
      getTracks: () => [{ stop: trackStop }, { stop: jest.fn() }],
    };

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        getUserMedia: jest.fn().mockResolvedValue(stream),
      },
    });

    setupDOM();
    installMediaRecorder();
    global.fetch = jest.fn();
  });

  afterEach(() => {
    jest.useRealTimers();
    if (realMediaDevices === undefined) {
      delete navigator.mediaDevices;
    } else {
      navigator.mediaDevices = realMediaDevices;
    }
    window.MediaRecorder = realMediaRecorder;
    delete global.fetch;
  });

  test('starts only after MediaRecorder starts and shows a Recording status', async () => {
    require('../app.js');

    await startRecording();

    expect(recorderInstances).toHaveLength(1);
    const recorder = recorderInstances[0];
    expect(recorder.start).toHaveBeenCalledTimes(1);
    expect(recorder.state).toBe('recording');
    expect(timerText()).toBe('00:00');
    expect(statusText()).toContain('Recording...');
    expect(recordingStatus()).toBe('Recording...');
  });

  test('updates the elapsed time once per second', async () => {
    require('../app.js');
    await startRecording();

    expect(timerText()).toBe('00:00');

    await advance(1000);
    expect(timerText()).toBe('00:01');

    await advance(2000);
    expect(timerText()).toBe('00:03');
  });

  test('stops and resets the timer when recording stops', async () => {
    require('../app.js');
    await startRecording();
    await advance(5000);
    expect(timerText()).toBe('00:05');

    document.getElementById('recordBtn').click();
    await advance(0);

    expect(recorderInstances[0].state).toBe('inactive');
    expect(timerText()).toBe('00:00');
    expect(statusText()).toContain('Recording complete');

    // If the interval were still running it would overwrite this with 00:00.
    document.getElementById('recordingTimer').textContent = '00:07';
    await advance(2000);
    expect(timerText()).toBe('00:07');
  });

  test('resets the timer when a new recording starts', async () => {
    require('../app.js');
    await startRecording();
    await advance(3000);
    expect(timerText()).toBe('00:03');

    document.getElementById('recordBtn').click(); // stop
    await advance(0);
    expect(timerText()).toBe('00:00');

    document.getElementById('recordBtn').click(); // new recording
    await advance(0);

    expect(recorderInstances).toHaveLength(2);
    expect(recorderInstances[1].start).toHaveBeenCalledTimes(1);
    expect(timerText()).toBe('00:00');

    await advance(1000);
    expect(timerText()).toBe('00:01');
  });

  test('handles microphone permission denial without starting the timer', async () => {
    navigator.mediaDevices.getUserMedia.mockRejectedValueOnce(
      Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
    );

    require('../app.js');
    await startRecording();

    expect(recorderInstances).toHaveLength(0);
    expect(timerText()).toBe('00:00');
    expect(statusText()).toBe('Idle');
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/microphone|recording/i);
  });

  test('handles MediaRecorder constructor failure', async () => {
    installMediaRecorder({ constructorThrows: true });
    require('../app.js');
    await startRecording();

    expect(timerText()).toBe('00:00');
    expect(statusText()).toBe('Idle');
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/microphone|recording/i);
  });

  test('handles MediaRecorder.start failure', async () => {
    installMediaRecorder({ startThrows: true });
    require('../app.js');
    await startRecording();

    expect(recorderInstances).toHaveLength(1);
    expect(timerText()).toBe('00:00');
    expect(statusText()).toBe('Idle');
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/microphone|recording/i);
  });

  test('handles MediaRecorder error events and clears the timer', async () => {
    require('../app.js');
    await startRecording();
    await advance(2000);
    expect(timerText()).toBe('00:02');

    recorderInstances[0].onerror();
    await advance(0);

    expect(timerText()).toBe('00:00');
    expect(statusText()).toBe('Recording error');
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(trackStop).toHaveBeenCalled();
  });

  test('handles recorder.stop failure without leaving the timer running', async () => {
    installMediaRecorder({ stopThrows: true });
    require('../app.js');
    await startRecording();
    await advance(1000);
    expect(timerText()).toBe('00:01');

    document.getElementById('recordBtn').click();
    await advance(0);

    expect(timerText()).toBe('00:00');
    expect(statusText()).toBe('Idle');
    expect(document.querySelector('.error-section').hidden).toBe(false);
    expect(document.getElementById('errorMessage').textContent).toMatch(/stop|recorder/i);
  });

  test('keeps audio capture and blob creation after a recording stops', async () => {
    require('../app.js');
    await startRecording();

    document.getElementById('recordBtn').click();
    await advance(0);

    const blob = window.VoiceToTelugu.getAudioBlob();
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('audio/webm');
    expect(blob.size).toBeGreaterThan(0);
    expect(document.getElementById('recordLabel').textContent).toBe('Record');
    expect(document.getElementById('processBtn').disabled).toBe(false);
  });

  test('does not start recording or upload automatically', async () => {
    require('../app.js');
    await advance(0);

    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(timerText()).toBe('00:00');
    expect(statusText()).toBe('Idle');
  });
});