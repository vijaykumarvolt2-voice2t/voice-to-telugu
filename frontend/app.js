/* Voice to Telugu - frontend application logic */

(function () {
  'use strict';

  // DOM elements
  const recordBtn = document.getElementById('recordBtn');
  const recordIcon = document.getElementById('recordIcon');
  const recordLabel = document.getElementById('recordLabel');
  const fileInput = document.getElementById('fileInput');
  const statusText = document.getElementById('statusText');
  const progressBar = document.getElementById('progressBar');
  const resultsSection = document.querySelector('.results-section');
  const errorSection = document.querySelector('.error-section');
  const errorMessage = document.getElementById('errorMessage');
  const dismissError = document.getElementById('dismissError');
  const englishText = document.getElementById('englishText');
  const teluguText = document.getElementById('teluguText');
  const downloadBtn = document.getElementById('downloadBtn');
  const retryBtn = document.getElementById('retryBtn');
  const recordingTimer = document.getElementById('recordingTimer');
  const recordingStatus = document.getElementById('recordingStatus');

  // State
  let mediaRecorder = null;
  let audioChunks = [];
  let lastAudioBlob = null; // held temporarily in memory only
  let isRecording = false;
  let isStopping = false;
  let recordingStartTime = 0;
  let recordingTimerInterval = null;
  let lastEnglishText = '';
  let lastTeluguText = '';

  // Turnstile verification state. A fresh, single-use token is obtained for
  // every backend request and is never reused. Each request gets its own widget
  // and callback, so a late callback from a previous challenge cannot resolve
  // a newer request.
  let turnstileWidgetId = null;
  let turnstilePending = null;
  let turnstileRequestSeq = 0;
  let isProcessing = false;

  // Configuration
  const CONFIG = {
    maxFileSizeBytes: 10 * 1024 * 1024, // 10 MB
    maxDurationSeconds: 300, // 5 minutes
    allowedTypes: ['audio/wav', 'audio/mpeg', 'audio/mp3', 'audio/webm', 'audio/mp4', 'audio/m4a', 'audio/ogg'],
    edgeFunctionUrl: '', // set at runtime from data attribute or env
  };

  const TURNSTILE_TIMEOUT_MS = 30000;
  const RECORDING_TICK_MS = 1000;

  // Development-only diagnostics. The static frontend has no bundler-time
  // NODE_ENV replacement, so localhost/loopback also counts as development.
  function isDevelopment() {
    if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production') {
      return false;
    }
    if (typeof window !== 'undefined' && window.location) {
      const host = window.location.hostname;
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '';
    }
    return false;
  }

  function logBackendDiagnostic(status, code) {
    if (!isDevelopment()) {
      return;
    }
    const allowed = ['turnstile_invalid', 'turnstile_unavailable'];
    const sanitizedCode = allowed.includes(code) ? code : 'unknown_backend_error';
    console.log('[turnstile] backend error', { status, code: sanitizedCode });
  }

  // ---- Duration detection helper ----
  function detectDuration(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const audio = new Audio();
      const cleanup = () => {
        URL.revokeObjectURL(url);
        audio.removeEventListener('loadedmetadata', onMetadata);
        audio.removeEventListener('error', onError);
      };
      const onMetadata = () => {
        cleanup();
        resolve(audio.duration || 0);
      };
      const onError = () => {
        cleanup();
        resolve(null); // unknown duration
      };
      audio.addEventListener('loadedmetadata', onMetadata, { once: true });
      audio.addEventListener('error', onError, { once: true });
      audio.preload = 'metadata';
      // Must be set after listeners are attached.
      audio.src = url;
    });
  }

  // ---- Status helpers ----
  function setStatus(text) {
    statusText.textContent = text;
  }

  function setProgress(percent) {
    progressBar.setAttribute('aria-valuenow', percent);
    progressBar.style.width = percent + '%';
  }

  // ---- Recording timer ----
  function formatDuration(totalSeconds) {
    const safeSeconds = Math.max(0, Math.floor(totalSeconds));
    const minutes = Math.floor(safeSeconds / 60);
    const seconds = safeSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  function updateRecordingTimer() {
    if (!recordingTimer) {
      return;
    }
    const elapsedSeconds = recordingStartTime ? Math.floor((Date.now() - recordingStartTime) / 1000) : 0;
    recordingTimer.textContent = formatDuration(elapsedSeconds);
  }

  function startRecordingTimer() {
    stopRecordingTimer();
    recordingStartTime = Date.now();
    updateRecordingTimer();
    recordingTimerInterval = setInterval(updateRecordingTimer, RECORDING_TICK_MS);
  }

  function stopRecordingTimer() {
    if (recordingTimerInterval !== null) {
      clearInterval(recordingTimerInterval);
      recordingTimerInterval = null;
    }
    recordingStartTime = 0;
  }

  function resetRecordingTimer() {
    stopRecordingTimer();
    if (recordingTimer) {
      recordingTimer.textContent = '00:00';
    }
  }

  function setRecordingStatus(text) {
    if (recordingStatus) {
      recordingStatus.textContent = text;
    }
  }

  function showError(message) {
    errorMessage.textContent = message;
    errorSection.hidden = false;
    resultsSection.hidden = true;
    setStatus('Error');
    setProgress(0);
  }

  function hideError() {
    errorSection.hidden = true;
  }

  function showResults() {
    resultsSection.hidden = false;
    errorSection.hidden = true;
  }

  function setResults(english, telugu) {
    lastEnglishText = english || '';
    lastTeluguText = telugu || '';
    englishText.value = lastEnglishText;
    teluguText.value = lastTeluguText;
    showResults();
    setStatus('Complete');
    setProgress(100);
  }

  function showRetry(show) {
    retryBtn.style.display = show ? 'inline-block' : 'none';
  }

  // ---- Recording ----
  function finalizeRecording() {
    if (mediaRecorder && mediaRecorder.stream) {
      mediaRecorder.stream.getTracks().forEach((track) => track.stop());
    }
    mediaRecorder = null;
    isRecording = false;
    isStopping = false;
    resetRecordingTimer();
    setRecordingUI(false);
  }

  async function startRecording() {
    if (isRecording || isStopping) {
      return;
    }

    hideError();
    resetRecordingTimer();
    setRecordingStatus('Idle');
    setStatus('Requesting microphone...');
    setProgress(0);

    let stream = null;
    let recorder = null;

    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        throw new Error('MediaDevices is not available');
      }
      if (typeof MediaRecorder === 'undefined') {
        throw new Error('MediaRecorder is not supported');
      }

      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recorder = new MediaRecorder(stream);
      mediaRecorder = recorder;
      audioChunks = [];

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          audioChunks.push(event.data);
        }
      };

      recorder.onstop = () => {
        const blob = new Blob(audioChunks, { type: 'audio/webm' });
        lastAudioBlob = blob;
        if (recorder.stream) {
          recorder.stream.getTracks().forEach((track) => track.stop());
        }
        mediaRecorder = null;
        isRecording = false;
        isStopping = false;
        resetRecordingTimer();
        setRecordingUI(false);
        setStatus('Recording complete. Ready to process.');
        setRecordingStatus('Recording complete');
        updateProcessButtonState();
      };

      recorder.onerror = () => {
        if (recorder.stream) {
          recorder.stream.getTracks().forEach((track) => track.stop());
        }
        mediaRecorder = null;
        isRecording = false;
        isStopping = false;
        resetRecordingTimer();
        setRecordingUI(false);
        showError('Microphone recording failed. Please try again or upload an audio file.');
        setStatus('Recording error');
        setRecordingStatus('Recording error');
      };

      recorder.start();
      isRecording = true;
      setRecordingUI(true);
      setStatus('Recording... speak now.');
      setRecordingStatus('Recording...');
      startRecordingTimer();
      updateProcessButtonState();
    } catch {
      if (recorder && recorder.state && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Ignore cleanup errors; the tracks are stopped below.
        }
      }
      if (stream) {
        stream.getTracks().forEach((track) => track.stop());
      }
      mediaRecorder = null;
      isRecording = false;
      isStopping = false;
      resetRecordingTimer();
      setRecordingUI(false);
      showError('Could not start recording. Please allow microphone access or upload an audio file instead.');
      setStatus('Idle');
      setRecordingStatus('Idle');
    }
  }

  function stopRecording() {
    if (!mediaRecorder || !isRecording || isStopping) {
      return;
    }
    isStopping = true;
    isRecording = false;
    resetRecordingTimer();
    setRecordingStatus('Finishing...');
    setStatus('Finishing recording...');
    try {
      mediaRecorder.stop();
    } catch {
      finalizeRecording();
      showError('Could not stop the recorder. Please try again or upload an audio file.');
      setStatus('Idle');
      setRecordingStatus('Idle');
    }
  }

  function setRecordingUI(recording) {
    isRecording = recording;
    recordBtn.classList.toggle('recording', recording);
    recordIcon.textContent = recording ? '&#10006;' : '&#9203;';
    recordLabel.textContent = recording ? 'Stop' : 'Record';
    recordBtn.setAttribute('aria-pressed', String(recording));
    fileInput.disabled = recording || isProcessing;
    if (recordingTimer) {
      recordingTimer.classList.toggle('recording-active', recording);
    }
    if (recordingStatus) {
      recordingStatus.classList.toggle('recording-active', recording);
    }
  }

  // ---- File validation ----
  function audioExtensionForMimeType(mimeType) {
    const normalized = String(mimeType || '').toLowerCase().split(';')[0].trim();
    const extensionsByMimeType = {
      'audio/webm': 'webm',
      'audio/wav': 'wav',
      'audio/wave': 'wav',
      'audio/x-wav': 'wav',
      'audio/mpeg': 'mp3',
      'audio/mp3': 'mp3',
      'audio/mp4': 'mp4',
      'audio/m4a': 'm4a',
      'audio/x-m4a': 'm4a',
      'audio/ogg': 'ogg',
      'audio/flac': 'flac',
      'audio/opus': 'opus',
    };
    return extensionsByMimeType[normalized] || 'webm';
  }

  function audioFileNameForBlob(blob) {
    if (blob && typeof blob.name === 'string' && blob.name.trim()) {
      return blob.name;
    }
    return `recording.${audioExtensionForMimeType(blob && blob.type)}`;
  }

  function validateFile(file) {
    if (!file) {
      return { valid: false, error: 'No file selected.' };
    }
    if (!CONFIG.allowedTypes.includes(file.type) && !file.type.startsWith('audio/')) {
      return { valid: false, error: 'Unsupported file type. Please upload an audio file (WAV, MP3, WebM, M4A).' };
    }
    if (file.size > CONFIG.maxFileSizeBytes) {
      return { valid: false, error: 'File too large. Maximum size is 10 MB.' };
    }
    return { valid: true, error: null };
  }

  // ---- Upload handling ----
  fileInput.addEventListener('change', async (event) => {
    const file = event.target.files[0];
    const validation = validateFile(file);
    if (!validation.valid) {
      showError(validation.error);
      fileInput.value = '';
      return;
    }

    // Duration check (best-effort; server also validates).
    let durationSeconds = null;
    try {
      durationSeconds = await detectDuration(file);
    } catch {
      durationSeconds = null;
    }

    if (durationSeconds !== null && durationSeconds > CONFIG.maxDurationSeconds) {
      showError(`Audio is too long (${Math.round(durationSeconds)}s). Maximum is ${CONFIG.maxDurationSeconds} seconds.`);
      fileInput.value = '';
      return;
    }

    hideError();
    lastAudioBlob = file;
    setRecordingStatus('Idle');
    setStatus('File selected. Ready to process.');
    setProgress(0);
    fileInput.value = ''; // reset so same file can be re-selected
  });

  recordBtn.addEventListener('click', () => {
    if (isRecording) {
      stopRecording();
    } else {
      hideError();
      startRecording();
    }
  });

  const processBtn = document.getElementById('processBtn');
  const scriptEl = document.querySelector('script[data-edge-function-url]');
  const edgeFunctionUrl = scriptEl ? scriptEl.getAttribute('data-edge-function-url') : '';

  // Cloudflare Turnstile site key is required in production; no silent test-key fallback.
  const __turnstileSiteKey = scriptEl ? scriptEl.getAttribute('data-turnstile-site-key') : null;
  if (!__turnstileSiteKey) {
    throw new Error('Turnstile Site Key is not configured. Set data-turnstile-site-key in index.html.');
  }

  function setProcessingUI(processing) {
    if (processBtn) {
      processBtn.disabled = processing || !lastAudioBlob;
    }
    recordBtn.disabled = processing;
    fileInput.disabled = processing || isRecording;
    if (retryBtn) {
      retryBtn.disabled = processing;
    }
    setProgress(processing ? 20 : 0);
  }

  function updateProcessButtonState() {
    if (!processBtn) {
      return;
    }
    processBtn.disabled = !lastAudioBlob || isRecording || isProcessing;
  }

  async function sendAudioForProcessing(blob) {
    if (isProcessing) {
      return;
    }
    isProcessing = true;
    setProcessingUI(true);
    hideError();
    resultsSection.hidden = true;
    setStatus('Preparing verification...');
    setRecordingStatus('Preparing...');

    let token;
    try {
      token = await obtainTurnstileToken();
      setStatus('Listening... transcribing audio.');
      setRecordingStatus('Listening...');
    } catch (error) {
      isProcessing = false;
      setProcessingUI(false);
      updateProcessButtonState();
      disposeTurnstileWidget();
      showError(verificationErrorMessage(error));
      setRecordingStatus('Idle');
      return;
    }

    const audioFileName = audioFileNameForBlob(blob);
    const formData = new FormData();
    formData.append('audio', blob, audioFileName);
    formData.append('turnstile_token', token);

    let response;
    try {
      response = await fetch(edgeFunctionUrl, {
        method: 'POST',
        body: formData,
      });
    } catch {
      isProcessing = false;
      setProcessingUI(false);
      updateProcessButtonState();
      disposeTurnstileWidget();
      showError('Network error. Could not reach the backend. Check your connection and the Edge Function URL.');
      setRecordingStatus('Idle');
      return;
    }

    isProcessing = false;
    setProcessingUI(false);
    updateProcessButtonState();
    disposeTurnstileWidget();

    if (!response.ok) {
      let detail = '';
      let code = '';
      try {
        const errBody = await response.json();
        detail = errBody.error || errBody.message || '';
        code = errBody.code || '';
      } catch {
        detail = response.statusText;
      }
      // Safe development diagnostic: status and generic error code only.
      // Never the raw body, the Turnstile token, or any secret.
      logBackendDiagnostic(response.status, code);
      if (response.status === 401) {
        showError('Verification failed. Please try again with a fresh challenge.');
      } else {
        showError(`Backend error (${response.status}): ${detail || 'Request failed.'}`);
      }
      setRecordingStatus('Idle');
      return;
    }

    let data;
    try {
      data = await response.json();
    } catch {
      showError('Unexpected response from the backend. Please try again.');
      setRecordingStatus('Idle');
      return;
    }
    handleProcessResult(data);
  }

  async function retryTranslation() {
    const english = (englishText.value || '').trim();
    if (!english) {
      showError('No English transcript available to retry translation.');
      return;
    }
    if (isProcessing) {
      return;
    }
    isProcessing = true;
    setProcessingUI(true);
    hideError();
    setStatus('Preparing verification...');
    setRecordingStatus('Preparing...');

    let token;
    try {
      token = await obtainTurnstileToken();
      setStatus('Translating...');
      setRecordingStatus('Translating...');
    } catch (error) {
      isProcessing = false;
      setProcessingUI(false);
      updateProcessButtonState();
      disposeTurnstileWidget();
      showError(verificationErrorMessage(error));
      setRecordingStatus('Idle');
      return;
    }

    let response;
    try {
      response = await fetch(edgeFunctionUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ english_text: english, turnstile_token: token }),
      });
    } catch {
      isProcessing = false;
      setProcessingUI(false);
      updateProcessButtonState();
      disposeTurnstileWidget();
      showError('Network error during translation retry.');
      setRecordingStatus('Idle');
      return;
    }

    isProcessing = false;
    setProcessingUI(false);
    updateProcessButtonState();
    disposeTurnstileWidget();

    if (!response.ok) {
      let detail = '';
      let code = '';
      try {
        const errBody = await response.json();
        detail = errBody.error || errBody.message || '';
        code = errBody.code || '';
      } catch {
        detail = response.statusText;
      }
      // Safe development diagnostic: status and generic error code only.
      // Never the raw body, the Turnstile token, or any secret.
      logBackendDiagnostic(response.status, code);
      if (response.status === 401) {
        showError('Verification failed. Please try again with a fresh challenge.');
      } else {
        showError(`Translation retry failed (${response.status}): ${detail || 'Request failed.'}`);
      }
      setRecordingStatus('Idle');
      return;
    }

    let data;
    try {
      data = await response.json();
    } catch {
      showError('Unexpected response from the backend. Please try again.');
      setRecordingStatus('Idle');
      return;
    }
    handleProcessResult(data);
  }

  function handleProcessResult(data) {
    const english = data.english_text || '';
    const telugu = data.roman_telugu_text || '';
    const translationError = data.translation_error || null;

    setResults(english, telugu);
    showRetry(!!translationError);

    if (translationError) {
      setStatus('Transcription complete. Translation failed — you can retry translation.');
      // Do not show a blocking error; English transcript is preserved.
    } else {
      setStatus('Complete');
    }
    setRecordingStatus('Complete');
    updateProcessButtonState();
  }

  // ---- Cloudflare Turnstile helpers ----
  function getTurnstileSiteKey() {
    const dataKey = scriptEl ? scriptEl.getAttribute('data-turnstile-site-key') : null;
    if (!dataKey) {
      throw new Error('Turnstile Site Key is not configured. Set data-turnstile-site-key in index.html.');
    }
    return dataKey;
  }

  function loadTurnstileApi() {
    if (window.turnstile) {
      return Promise.resolve(window.turnstile);
    }
    const existing = document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]');
    if (existing) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Turnstile API load timed out')), 15000);
        const cleanup = () => clearTimeout(timer);
        const onLoad = () => {
          cleanup();
          if (window.turnstile) {
            resolve(window.turnstile);
          } else {
            reject(new Error('Turnstile API failed to initialize'));
          }
        };
        const onError = () => {
          cleanup();
          reject(new Error('Turnstile API failed to load'));
        };
        existing.addEventListener('load', onLoad, { once: true });
        existing.addEventListener('error', onError, { once: true });
        if (window.turnstile) {
          cleanup();
          resolve(window.turnstile);
        }
      });
    }
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      const timer = setTimeout(() => reject(new Error('Turnstile API load timed out')), 15000);
      const cleanup = () => clearTimeout(timer);
      script.onload = () => {
        cleanup();
        if (window.turnstile) {
          resolve(window.turnstile);
        } else {
          reject(new Error('Turnstile API failed to initialize'));
        }
      };
      script.onerror = () => {
        cleanup();
        reject(new Error('Turnstile API failed to load'));
      };
      document.head.appendChild(script);
    });
  }

  function ensureTurnstileContainer() {
    let container = document.getElementById('turnstile-widget');
    if (!container) {
      container = document.createElement('div');
      container.id = 'turnstile-widget';
      container.className = 'turnstile-widget';
      document.body.appendChild(container);
    }
    return container;
  }

  function disposeTurnstileWidget() {
    if (turnstileWidgetId !== null && window.turnstile) {
      try {
        window.turnstile.reset(turnstileWidgetId);
      } catch {
        // Ignore reset failures; the widget is being discarded anyway.
      }
      let removed = false;
      if (typeof window.turnstile.remove === 'function') {
        try {
          window.turnstile.remove(turnstileWidgetId);
          removed = true;
        } catch {
          removed = false;
        }
      }
      if (!removed) {
        ensureTurnstileContainer().innerHTML = '';
      }
    }
    turnstileWidgetId = null;
    if (turnstilePending) {
      const pending = turnstilePending;
      turnstilePending = null;
      pending.reject(new Error('Turnstile widget was reset'));
    }
  }

  function obtainTurnstileToken() {
    const requestSeq = ++turnstileRequestSeq;
    if (turnstilePending && turnstilePending.requestSeq !== requestSeq) {
      const previous = turnstilePending;
      turnstilePending = null;
      previous.reject(new Error('Turnstile verification was replaced'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutId = null;

      const cleanup = () => {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (turnstilePending && turnstilePending.requestSeq === requestSeq) {
          turnstilePending = null;
        }
      };

      const settle = (fn, value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        fn(value);
      };

      turnstilePending = {
        requestSeq,
        resolve: (token) => settle(resolve, token),
        reject: (error) => settle(reject, error),
      };

      timeoutId = setTimeout(() => {
        settle(reject, new Error('Turnstile verification timed out'));
      }, TURNSTILE_TIMEOUT_MS);

      (async () => {
        try {
          const turnstile = await loadTurnstileApi();
          if (settled) {
            return;
          }

          // Reset any previous widget/token before starting a fresh challenge.
          if (turnstileWidgetId !== null && turnstile) {
            try {
              turnstile.reset(turnstileWidgetId);
            } catch {
              // Ignore reset failures; the old token is discarded with the widget.
            }
          }

          // Render a widget bound to this specific request. Re-rendering (rather
          // than reusing one shared callback) guarantees a stale challenge from
          // a previous request cannot resolve this one.
          if (turnstileWidgetId !== null) {
            let removed = false;
            if (typeof turnstile.remove === 'function') {
              try {
                turnstile.remove(turnstileWidgetId);
                removed = true;
              } catch {
                removed = false;
              }
            }
            if (!removed) {
              ensureTurnstileContainer().innerHTML = '';
            }
          }
          turnstileWidgetId = null;

          const container = ensureTurnstileContainer();
          const widgetId = turnstile.render(container, {
            sitekey: getTurnstileSiteKey(),
            action: 'transcribe_and_translate',
            execution: 'execute',
            callback: (token) => {
              if (settled || requestSeq !== turnstileRequestSeq) {
                return;
              }
              if (typeof token !== 'string' || token.length === 0) {
                settle(reject, new Error('Turnstile did not return a token'));
                return;
              }
              settle(resolve, token);
            },
            'error-callback': (code) => {
              if (settled || requestSeq !== turnstileRequestSeq) {
                return;
              }
              const error = new Error('Turnstile verification failed');
              if (typeof code === 'string' && code.length > 0) {
                error.turnstileCode = code;
              }
              settle(reject, error);
            },
            'expired-callback': () => {
              if (settled || requestSeq !== turnstileRequestSeq) {
                return;
              }
              settle(reject, new Error('Turnstile token expired'));
            },
            'timeout-callback': () => {
              if (settled || requestSeq !== turnstileRequestSeq) {
                return;
              }
              settle(reject, new Error('Turnstile verification timed out'));
            },
          });

          if (settled) {
            return;
          }
          turnstileWidgetId = widgetId;

          try {
            const execution = turnstile.execute(widgetId);
            if (execution && typeof execution.then === 'function') {
              execution.catch((error) => {
                if (!settled) {
                  settle(reject, error instanceof Error ? error : new Error('Turnstile execution failed'));
                }
              });
            }
          } catch (error) {
            if (!settled) {
              settle(reject, error instanceof Error ? error : new Error('Turnstile execution failed'));
            }
          }
        } catch (error) {
          if (!settled) {
            settle(reject, error instanceof Error ? error : new Error('Turnstile initialization failed'));
          }
        }
      })();
    });
  }

  function verificationErrorMessage(error) {
    const message = error && error.message ? String(error.message) : '';
    if (/timeout/i.test(message)) {
      return 'Verification timed out. Please try again.';
    }
    if (/load|initializ/i.test(message)) {
      return 'Could not load the verification widget. Check your connection and try again.';
    }
    let text = 'We could not complete verification. Please try again in a moment.';
    const code = error && error.turnstileCode ? String(error.turnstileCode) : '';
    if (code) {
      text += ` Cloudflare reported: ${code}.`;
      if (/invalid-domain|invalid-sitekey/i.test(code)) {
        text += ' Check that this site key allows the domain where the app is opened.';
      }
    }
    return text;
  }

  if (processBtn) {
    processBtn.addEventListener('click', () => {
      if (!lastAudioBlob) {
        return;
      }
      sendAudioForProcessing(lastAudioBlob);
    });
  }

  // Re-enable process button when audio becomes available.
  fileInput.addEventListener('change', () => {
    setTimeout(updateProcessButtonState, 0);
  });
  recordBtn.addEventListener('click', () => {
    // toggled inside handler; update state after a tick
    setTimeout(updateProcessButtonState, 0);
  });

  // ---- Copy to clipboard ----
  document.querySelectorAll('.btn-copy').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-target');
      const textarea = document.getElementById(targetId);
      const text = textarea.value.trim();
      if (!text) {
        return;
      }
      navigator.clipboard.writeText(text).then(() => {
        btn.classList.add('copied');
        btn.textContent = 'Copied!';
        setTimeout(() => {
          btn.classList.remove('copied');
          btn.textContent = 'Copy ' + (targetId === 'englishText' ? 'English' : 'Telugu');
        }, 1500);
      });
    });
  });

  // ---- Download ----
  downloadBtn.addEventListener('click', () => {
    const english = englishText.value.trim();
    const telugu = teluguText.value.trim();
    if (!english && !telugu) {
      return;
    }
    const content =
      'Voice to Telugu Results\n' +
      '========================\n\n' +
      'English transcript:\n' + (english || '(not available)') + '\n\n' +
      'Roman Telugu translation:\n' + (telugu || '(not available)') + '\n';
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'voice-to-telugu-result.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  dismissError.addEventListener('click', hideError);

  retryBtn.addEventListener('click', () => {
    retryTranslation();
  });

  // Expose for integration (M8)
  window.VoiceToTelugu = {
    getAudioBlob: () => lastAudioBlob,
    getEnglishText: () => lastEnglishText,
    setStatus,
    setProgress,
    showError,
    hideError,
    showResults,
    setResults: (english, telugu) => {
      lastEnglishText = english || '';
      lastTeluguText = telugu || '';
      englishText.value = lastEnglishText;
      teluguText.value = lastTeluguText;
      showResults();
      setStatus('Complete');
      setProgress(100);
    },
    showRetry: (show) => {
      retryBtn.style.display = show ? 'inline-block' : 'none';
    },
    CONFIG,
     validateFile,
     sendAudioForProcessing,
     audioFileNameForBlob,
     audioExtensionForMimeType,
    getRecordingTimer: () => (recordingTimer ? recordingTimer.textContent : '00:00'),
    getRecordingStatus: () => (recordingStatus ? recordingStatus.textContent : ''),
    isRecordingNow: () => isRecording,
  };

})();
