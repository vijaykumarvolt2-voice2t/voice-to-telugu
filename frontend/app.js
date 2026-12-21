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
  let lastProviders = {};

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

  // ---- Recording ----
  async function startRecording() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaRecorder = new MediaRecorder(stream);
      audioChunks = [];

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) audioChunks.push(event.data);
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
    if (!file) return { valid: false, error: 'No file selected.' };
    if (!CONFIG.allowedTypes.includes(file.type) && !file.type.startsWith('audio/')) {
      return { valid: false, error: 'Unsupported file type. Please upload an audio file (WAV, MP3, WebM, M4A).' };
    }
    if (file.size > CONFIG.maxFileSizeBytes) {
      return { valid: false, error: 'File too large. Maximum size is 10 MB.' };
    }
    return { valid: true, error: null };
  }

  // ---- Audio blob validation (size) ----
  function validateBlob(blob) {
    if (!blob) return { valid: false, error: 'No audio available.' };
    if (blob.size === 0) return { valid: false, error: 'Audio is empty.' };
    if (blob.size > CONFIG.maxFileSizeBytes) {
      return { valid: false, error: 'Audio too large. Maximum size is 10 MB.' };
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

  // ---- Copy to clipboard ----
  document.querySelectorAll('.btn-copy').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-target');
      const textarea = document.getElementById(targetId);
      const text = textarea.value.trim();
      if (!text) return;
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
    if (!english && !telugu) return;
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

  // Expose for integration (M8)
  window.VoiceToTelugu = {
    getAudioBlob: () => lastAudioBlob,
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
    setProviders: (providers) => {
      lastProviders = providers || {};
    },
    showRetry: (show) => {
      retryBtn.style.display = show ? 'inline-block' : 'none';
    },
    CONFIG,
  };

})();
