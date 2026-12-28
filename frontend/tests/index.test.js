const fs = require('fs');
const path = require('path');

describe('index.html integration', () => {
  let fetchMock;
  let turnstile;
  let rendered;
  let executed;
  let realAudio;
  let realCreateObjectURL;
  let realRevokeObjectURL;

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    jest.resetModules();

    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
    expect(bodyMatch).not.toBeNull();
    document.body.innerHTML = bodyMatch[1];

    rendered = [];
    executed = [];
    let nextId = 0;

    turnstile = {
      render: jest.fn((containerId, options) => {
        const id = `widget-${++nextId}`;
        rendered.push({ id, options });
        return id;
      }),
      execute: jest.fn((widgetId) => {
        executed.push(widgetId);
        return Promise.resolve(undefined);
      }),
      reset: jest.fn(),
      remove: jest.fn(),
    };
    window.turnstile = turnstile;

    fetchMock = jest.fn(() => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ english_text: 'hello world', roman_telugu_text: 'namaskaram' }),
      text: () => Promise.resolve(''),
    }));
    global.fetch = fetchMock;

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

  test('renders the timer and completes a request with the callback token', async () => {
    expect(document.getElementById('recordingTimer').textContent).toBe('00:00');
    expect(document.getElementById('recordingStatus').textContent).toBe('Idle');

    const fileInput = document.getElementById('fileInput');
    const file = new File(['fake-audio'], 'recording.webm', { type: 'audio/webm' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new Event('change', { bubbles: false }));
    await flush();
    await flush();

    document.getElementById('processBtn').click();
    await flush();
    await flush();

    expect(rendered).toHaveLength(1);
    expect(rendered[0].options.execution).toBe('execute');
    expect(executed).toEqual([rendered[0].id]);

    rendered[0].options.callback('real-page-token');
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = fetchMock.mock.calls[0][1].body;
    expect(body.get('turnstile_token')).toBe('real-page-token');
    expect(body.get('audio')).toBeTruthy();
  });

  test('records audio upload includes a supported filename extension', async () => {
    const turnstileRendered = [];
    let nextId = 0;
    window.turnstile.render = jest.fn((container, options) => {
      const id = `widget-${++nextId}`;
      turnstileRendered.push({ id, options });
      return id;
    });
    window.turnstile.execute = jest.fn(() => undefined);

    const blob = new Blob(['fake-audio'], { type: 'audio/webm' });
    window.VoiceToTelugu.sendAudioForProcessing(blob);
    await flush();
    await flush();

    expect(turnstileRendered).toHaveLength(1);
    turnstileRendered[0].options.callback('recorded-audio-token');
    await flush();
    await flush();

    expect(fetchMock).toHaveBeenCalled();
    const body = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][1].body;
    expect(body.get('audio').name).toBe('recording.webm');
  });

});