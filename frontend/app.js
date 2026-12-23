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

  // State
  let mediaRecorder = null;
  let audioChunks = [];
  let lastAudioBlob = null; // held temporarily in memory only
  let isRecording = false;
  let lastEnglishText = '';
  let lastTeluguText = '';

  // Turnstile verification state. A fresh, single-use token is obtained for
  // every backend request and is never reused. The widget ID tracks the
  // rendered widget so it can be reset (invalidating its token) between uses.
  let turnstileWidgetId = null;
  let isProcessing = false;

  // Configuration
  const CONFIG = {
    maxFileSizeBytes: 10 * 1024 * 1024, // 10 MB
    maxDurationSeconds: 300, // 5 minutes
    allowedTypes: ['audio/wav', 'audio/mpeg', 'audio/mp3', 'audio/webm', 'audio/mp4', 'audio/m4a', 'audio/ogg'],
    edgeFunctionUrl: '', // set at runtime from data attribute or env
  };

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
  async function startRecording() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaRecorder = new MediaRecorder(stream);
      audioChunks = [];

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunks.push(event.data);
        }
      };

      mediaRecorder.onstop = () => {
        const blob = new Blob(audioChunks, { type: 'audio/webm' });
        lastAudioBlob = blob;
        stream.getTracks().forEach((track) => track.stop());
        mediaRecorder = null;
        setRecordingUI(false);
        setStatus('Recording complete. Ready to process.');
      };

      mediaRecorder.onerror = () => {
        stream.getTracks().forEach((track) => track.stop());
        mediaRecorder = null;
        setRecordingUI(false);
        showError('Microphone recording failed. Please try again or upload a file.');
      };

      mediaRecorder.start();
      isRecording = true;
      setRecordingUI(true);
      setStatus('Recording... speak now.');
      setProgress(0);
    } catch (err) {
      console.error(err);
      showError('Could not access the microphone. Please allow microphone access or upload an audio file instead.');
    }
  }

  function stopRecording() {
    if (mediaRecorder && isRecording) {
      mediaRecorder.stop();
      isRecording = false;
    }
  }

  function setRecordingUI(recording) {
    isRecording = recording;
    recordBtn.classList.toggle('recording', recording);
    recordIcon.textContent = recording ? '&#10006;' : '&#9203;';
    recordLabel.textContent = recording ? 'Stop' : 'Record';
    recordBtn.setAttribute('aria-pressed', recording);
    fileInput.disabled = recording;
  }

  // ---- File validation ----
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
    } catch (err) {
      durationSeconds = null;
    }

    if (durationSeconds !== null && durationSeconds > CONFIG.maxDurationSeconds) {
      showError(`Audio is too long (${Math.round(durationSeconds)}s). Maximum is ${CONFIG.maxDurationSeconds} seconds.`);
      fileInput.value = '';
      return;
    }

    hideError();
    lastAudioBlob = file;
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
    setStatus('Verifying...');

    let token;
    try {
      token = await obtainTurnstileToken();
    } catch {
      isProcessing = false;
      setProcessingUI(false);
      updateProcessButtonState();
      resetTurnstile();
      showError('Verification could not be completed. Please refresh the page and try again.');
      return;
    }

    const formData = new FormData();
    formData.append('audio', blob);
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
      resetTurnstile();
      showError('Network error. Could not reach the backend. Check your connection and the Edge Function URL.');
      return;
    }

    isProcessing = false;
    setProcessingUI(false);
    updateProcessButtonState();
    resetTurnstile();

    if (!response.ok) {
      let detail = '';
      try {
        const errBody = await response.json();
        detail = errBody.error || errBody.message || '';
      } catch {
        detail = response.statusText;
      }
      if (response.status === 401) {
        showError('Verification failed or expired. Please refresh the page and try again.');
      } else {
        showError(`Backend error (${response.status}): ${detail || 'Request failed.'}`);
      }
      return;
    }

    const data = await response.json();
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
    setStatus('Retrying translation...');

    let token;
    try {
      token = await obtainTurnstileToken();
    } catch {
      isProcessing = false;
      setProcessingUI(false);
      updateProcessButtonState();
      resetTurnstile();
      showError('Verification could not be completed. Please refresh the page and try again.');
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
      resetTurnstile();
      showError('Network error during translation retry.');
      return;
    }

    isProcessing = false;
    setProcessingUI(false);
    updateProcessButtonState();
    resetTurnstile();

    if (!response.ok) {
      let detail = '';
      try {
        const errBody = await response.json();
        detail = errBody.error || errBody.message || '';
      } catch {
        detail = response.statusText;
      }
      if (response.status === 401) {
        showError('Verification failed or expired. Please refresh the page and try again.');
      } else {
        showError(`Translation retry failed (${response.status}): ${detail || 'Request failed.'}`);
      }
      return;
    }

    const data = await response.json();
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

  async function loadTurnstileApi() {
    if (window.turnstile) {
      return window.turnstile;
    }
    const existing = document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]');
    if (existing) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Turnstile API load timed out')), 15000);
        const cleanup = () => clearTimeout(timer);
        existing.addEventListener('load', () => { cleanup(); resolve(window.turnstile); }, { once: true });
        existing.addEventListener('error', () => { cleanup(); reject(new Error('Turnstile API failed to load')); }, { once: true });
      });
    }
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      const timer = setTimeout(() => reject(new Error('Turnstile API load timed out')), 15000);
      const cleanup = () => clearTimeout(timer);
      script.onload = () => { cleanup(); resolve(window.turnstile); };
      script.onerror = () => { cleanup(); reject(new Error('Turnstile API failed to load')); };
      document.head.appendChild(script);
    });
  }

  async function renderTurnstileWidget() {
    if (turnstileWidgetId !== null) {
      return turnstileWidgetId;
    }
    const turnstile = await loadTurnstileApi();
    const container = ensureTurnstileContainer();
    turnstileWidgetId = turnstile.render(container.id, {
      sitekey: getTurnstileSiteKey(),
      action: 'transcribe_and_translate',
    });
    return turnstileWidgetId;
  }

  async function obtainTurnstileToken() {
    // Never reuse a token: invalidate any previously issued token first so
    // every backend request carries a fresh, single-use token.
    resetTurnstile();
    await renderTurnstileWidget();
    const token = await window.turnstile.execute(turnstileWidgetId);
    if (!token || typeof token !== 'string' || token.length === 0) {
      throw new Error('Turnstile did not return a token');
    }
    return token;
  }

  function resetTurnstile() {
    if (window.turnstile && turnstileWidgetId !== null) {
      try {
        window.turnstile.reset(turnstileWidgetId);
      } catch {
        // Ignore reset failures; the token is already discarded.
      }
    }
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
  };

})();
