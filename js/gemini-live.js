const WS_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToInt16Array(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

const CANNED_LLM_REFUSAL_PATTERNS = [
  /\b(i['’]?m|i am)\s+(just|only|merely)?\s*a\s+(large\s+)?(language\s+model|text[- ]based\s+ai|ai\s+language\s+model)\b/i,
  /\bas\s+an?\s+(large\s+)?(language\s+model|ai(\s+language\s+model)?)\b/i,
  /\blanguage\s+model\b.{0,80}\b(can['’]?t|cannot|unable|don['’]?t\s+have|no\s+ability|not\s+able)\b/i,
  /\b(can['’]?t|cannot|unable\s+to)\s+help\s+with\s+that\b.{0,80}\b(language\s+model|ai)\b/i,
  /\b(can['’]?t|cannot|don['’]?t\s+have\s+the\s+ability\s+to|unable\s+to)\s+(see\s+you|access\s+your\s+camera|watch\s+you|view\s+your\s+camera|hear\s+you|speak\s+aloud)\b/i,
  /언어\s*모델(이라|이기\s*때문에|로서|일\s*뿐).{0,40}(도와드릴|할\s*수\s*없|볼\s*수\s*없)/,
];

/**
 * Detects Gemini Live's known canned safety/capability refusal phrases
 * ("I'm just a language model and can't help with that", etc.) that otherwise
 * poison and lock the entire WebSocket session in an infinite refusal loop.
 */
export function isCannedLlmRefusal(text) {
  const clean = String(text || '').trim();
  if (clean.length < 12) return false;
  return CANNED_LLM_REFUSAL_PATTERNS.some((re) => re.test(clean));
}

const LEVELER_TARGET_RMS = 0.2; // ~ -14 dBFS clear broadcast speech
const LEVELER_SPEECH_FLOOR = 0.012; // ~ -38 dBFS: ignore breaths/silence so gain never pumps
const LEVELER_MIN_GAIN = 0.65;
const LEVELER_MAX_GAIN = 2.8;
const LEVELER_ATTACK_TAU_S = 0.14; // quickly tame sudden loud bursts
const LEVELER_RELEASE_TAU_S = 0.42; // smoothly lift quiet passages without pumping
const SOFT_CLIP_KNEE = 0.88;
const SOFT_CLIP_HEADROOM = 0.11;

/**
 * Voice-activity-gated smooth RMS leveler for 16-bit PCM speech chunks.
 * Smoothly normalizes quiet and loud Gemini Live passages to a consistent level
 * with sample-by-sample gain ramping and soft-knee saturation (zero clicks/clipping).
 */
export function levelPcmChunk(int16, levelerState, sampleRate = 24000, isFreshStart = false) {
  const len = int16.length;
  const float32 = new Float32Array(len);
  let sumSq = 0;

  for (let i = 0; i < len; i++) {
    const s = int16[i] / 32768;
    float32[i] = s;
    sumSq += s * s;
  }

  const chunkRms = len > 0 ? Math.sqrt(sumSq / len) : 0;
  const prevGain = Number.isFinite(levelerState.gain) ? levelerState.gain : 1.25;
  let nextGain = prevGain;

  if (chunkRms >= LEVELER_SPEECH_FLOOR) {
    const desired = Math.max(
      LEVELER_MIN_GAIN,
      Math.min(LEVELER_MAX_GAIN, LEVELER_TARGET_RMS / chunkRms)
    );
    const dt = len / Math.max(8000, sampleRate);
    const tau = desired < prevGain ? LEVELER_ATTACK_TAU_S : LEVELER_RELEASE_TAU_S;
    const alpha = 1 - Math.exp(-dt / tau);
    nextGain = prevGain + (desired - prevGain) * alpha;
    levelerState.gain = nextGain;
  }

  const invLen = len > 1 ? 1 / (len - 1) : 0;
  const fadeSamples = isFreshStart ? Math.min(len, Math.round(sampleRate * 0.003)) : 0;

  for (let i = 0; i < len; i++) {
    const g = prevGain + (nextGain - prevGain) * (i * invLen);
    let y = float32[i] * g;
    if (fadeSamples > 0 && i < fadeSamples) {
      y *= i / fadeSamples;
    }
    const ay = Math.abs(y);
    if (ay > SOFT_CLIP_KNEE) {
      y = Math.sign(y) * (SOFT_CLIP_KNEE + SOFT_CLIP_HEADROOM * Math.tanh((ay - SOFT_CLIP_KNEE) / SOFT_CLIP_HEADROOM));
    }
    float32[i] = y;
  }

  return { float32, chunkRms, prevGain, nextGain };
}

/**
 * Smooth, interruptible 24kHz PCM player with Broadcast Voice Leveler,
 * DynamicsCompressor + Peak Limiter, user volume boost, and clean 3D lip-sync tap.
 */
export class PcmAudioPlayer {
  constructor(
    onSpeakingChange,
    { onAudibleAudio = null, onSilentStreamDetected = null, volumeBoost = 1.5 } = {}
  ) {
    this.ctx = null;
    this.ownsCtx = true;
    this.inputNode = null;
    this.highpassNode = null;
    this.voiceCompressor = null;
    this.analyser = null;
    this.gainNode = null;
    this.peakLimiter = null;
    this.lipsyncNode = null;
    this.freqData = null;
    this.nextStartTime = 0;
    this.activeSources = new Set();
    this.onSpeakingChange = onSpeakingChange;
    this.onAudibleAudio = onAudibleAudio;
    this.onSilentStreamDetected = onSilentStreamDetected;
    this.volumeBoost = Math.max(0.8, Math.min(2.6, Number(volumeBoost) || 1.5));
    this.levelerState = { gain: 1.3 };
    this.isSpeaking = false;
    this.speakingEndTimer = null;
    this.jitterBufferSec = 0.095; // starts at 95ms cushion; adapts up to 220ms if Wi-Fi/CPU underruns occur
    this.underrunCount = 0;
    this.cleanChunksStreak = 0;
    this.totalSpeakingMs = 0;
    this.audibleChunksCount = 0;
    this.silentChunksStreak = 0;
    this.silentAlertFiredForTurn = false;
  }

  resetTurnAudioStats() {
    this.silentChunksStreak = 0;
    this.silentAlertFiredForTurn = false;
  }

  setVolumeBoost(multiplier = 1.5) {
    const safe = Math.max(0.8, Math.min(2.6, Number(multiplier) || 1.5));
    this.volumeBoost = safe;
    if (this.gainNode && this.ctx && this.ctx.state !== 'closed') {
      try {
        this.gainNode.gain.setTargetAtTime(safe, this.ctx.currentTime, 0.025);
      } catch {
        this.gainNode.gain.value = safe;
      }
    }
    return safe;
  }

  setLipsyncNode(node = null) {
    if (this.lipsyncNode && this.voiceCompressor) {
      try {
        this.voiceCompressor.disconnect(this.lipsyncNode);
      } catch {
        // ignore
      }
    }
    this.lipsyncNode = node || null;
    if (this.lipsyncNode && this.voiceCompressor) {
      try {
        this.voiceCompressor.connect(this.lipsyncNode);
      } catch {
        // ignore
      }
    }
  }

  async init(externalTarget = null) {
    await this.close();
    this.audibleChunksCount = 0;
    this.silentChunksStreak = 0;
    this.silentAlertFiredForTurn = false;
    this.levelerState = { gain: 1.3 };

    if (externalTarget && typeof externalTarget.volumeBoost === 'number') {
      this.volumeBoost = Math.max(0.8, Math.min(2.6, externalTarget.volumeBoost));
    }

    if (externalTarget && externalTarget.audioCtx && externalTarget.audioCtx.state !== 'closed') {
      this.ctx = externalTarget.audioCtx;
      this.ownsCtx = false;
    } else {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      try {
        this.ctx = new AudioCtx({ latencyHint: 'playback' });
      } catch {
        this.ctx = new AudioCtx();
      }
      this.ownsCtx = true;
    }

    // Studio Broadcast Voice Chain:
    // source -> highpass(85Hz) -> voiceCompressor -> [lipsyncNode] + [analyser -> masterGain -> peakLimiter -> destination]
    this.highpassNode = this.ctx.createBiquadFilter();
    this.highpassNode.type = 'highpass';
    this.highpassNode.frequency.value = 85;
    this.highpassNode.Q.value = 0.707;
    this.inputNode = this.highpassNode;

    this.voiceCompressor = this.ctx.createDynamicsCompressor();
    this.voiceCompressor.threshold.value = -20;
    this.voiceCompressor.knee.value = 14;
    this.voiceCompressor.ratio.value = 3.0;
    this.voiceCompressor.attack.value = 0.008;
    this.voiceCompressor.release.value = 0.18;

    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 128;
    this.analyser.smoothingTimeConstant = 0.72;
    this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

    this.gainNode = this.ctx.createGain();
    this.gainNode.gain.value = this.volumeBoost;

    this.peakLimiter = this.ctx.createDynamicsCompressor();
    this.peakLimiter.threshold.value = -1.5;
    this.peakLimiter.knee.value = 2;
    this.peakLimiter.ratio.value = 18;
    this.peakLimiter.attack.value = 0.002;
    this.peakLimiter.release.value = 0.06;

    this.highpassNode.connect(this.voiceCompressor);
    this.voiceCompressor.connect(this.analyser);
    this.analyser.connect(this.gainNode);
    this.gainNode.connect(this.peakLimiter);

    const outDest = externalTarget?.destinationNode || this.ctx.destination;
    this.peakLimiter.connect(outDest);

    if (externalTarget?.lipsyncNode) {
      this.setLipsyncNode(externalTarget.lipsyncNode);
    }

    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }
    this.nextStartTime = this.ctx.currentTime;
  }

  enqueueBase64Pcm(base64Data, sampleRate = 24000) {
    if (!this.ctx || this.ctx.state === 'closed' || !this.inputNode) return false;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }

    const int16 = base64ToInt16Array(base64Data);
    if (int16.length === 0) return false;

    // Filter Gemini 3.8 Live silent-turn bug (repeated 1-sample "AAA=" or all-zero digital silence)
    let maxAbs = 0;
    const step = int16.length > 256 ? 4 : 1;
    for (let i = 0; i < int16.length; i += step) {
      const a = Math.abs(int16[i]);
      if (a > maxAbs) {
        maxAbs = a;
        if (maxAbs > 16) break;
      }
    }
    if (int16.length < 8 || maxAbs <= 8) {
      this.silentChunksStreak += 1;
      if (this.silentChunksStreak >= 14 && !this.silentAlertFiredForTurn) {
        this.silentAlertFiredForTurn = true;
        this.onSilentStreamDetected?.(this.silentChunksStreak);
      }
      return false;
    }

    this.silentChunksStreak = 0;
    this.audibleChunksCount += 1;
    this.onAudibleAudio?.(this.audibleChunksCount);

    const now = this.ctx.currentTime;
    const isUnderrun = this.isSpeaking && this.nextStartTime < now + 0.008;
    const isFreshStart = !this.isSpeaking || isUnderrun;

    if (isUnderrun) {
      this.underrunCount += 1;
      this.cleanChunksStreak = 0;
      // Dynamically widen jitter cushion up to 220ms when Wi-Fi or CPU hiccups cause underruns
      this.jitterBufferSec = Math.min(0.22, this.jitterBufferSec + 0.035);
    } else if (this.isSpeaking) {
      this.cleanChunksStreak += 1;
      if (this.cleanChunksStreak >= 40 && this.jitterBufferSec > 0.095) {
        this.jitterBufferSec = Math.max(0.095, this.jitterBufferSec - 0.015);
        this.cleanChunksStreak = 0;
      }
    }

    if (this.speakingEndTimer) {
      clearTimeout(this.speakingEndTimer);
      this.speakingEndTimer = null;
    }

    const { float32 } = levelPcmChunk(int16, this.levelerState, sampleRate, isFreshStart);

    const audioBuffer = this.ctx.createBuffer(1, float32.length, sampleRate);
    audioBuffer.copyToChannel(float32, 0);

    const source = this.ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.inputNode);

    // Adaptive jitter cushion (95ms..220ms) absorbs Wi-Fi bursts & main-thread hiccups without choppy gaps
    const startTime = isFreshStart ? Math.max(now + this.jitterBufferSec, this.nextStartTime) : this.nextStartTime;
    this.nextStartTime = startTime + audioBuffer.duration;
    this.totalSpeakingMs += audioBuffer.duration * 1000;

    this.activeSources.add(source);
    if (!this.isSpeaking) {
      this.isSpeaking = true;
      this.onSpeakingChange?.(true);
    }

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) {
        // NEVER gate scheduling on ctx.currentTime >= nextStartTime - 0.04:
        // on Safari/iPadOS/Chrome playback latency, onended can fire >40ms before ctx.currentTime catches up,
        // which previously skipped scheduling forever and permanently locked isSpeaking=true (muting the child's mic!).
        const remainingMs = this.ctx ? Math.max(0, (this.nextStartTime - this.ctx.currentTime) * 1000) : 0;
        const delayMs = Math.min(800, Math.round(remainingMs) + 160);
        if (this.speakingEndTimer) clearTimeout(this.speakingEndTimer);
        this.speakingEndTimer = setTimeout(() => {
          this.speakingEndTimer = null;
          if (this.activeSources.size === 0 && this.isSpeaking) {
            this.isSpeaking = false;
            this.onSpeakingChange?.(false);
          }
        }, delayMs);
      }
    };

    source.start(startTime);
    return true;
  }

  notifyTurnComplete() {
    if (this.isSpeaking && this.activeSources.size === 0 && !this.speakingEndTimer) {
      this.speakingEndTimer = setTimeout(() => {
        this.speakingEndTimer = null;
        if (this.activeSources.size === 0 && this.isSpeaking) {
          this.isSpeaking = false;
          this.onSpeakingChange?.(false);
        }
      }, 120);
    }
  }

  forceSpeakingIdle() {
    if (this.speakingEndTimer) {
      clearTimeout(this.speakingEndTimer);
      this.speakingEndTimer = null;
    }
    if (this.activeSources.size === 0 && this.isSpeaking) {
      this.isSpeaking = false;
      this.onSpeakingChange?.(false);
    }
  }

  interrupt() {
    if (this.speakingEndTimer) {
      clearTimeout(this.speakingEndTimer);
      this.speakingEndTimer = null;
    }
    for (const source of this.activeSources) {
      try {
        source.stop();
        source.disconnect();
      } catch {
        // Ignore already stopped nodes
      }
    }
    this.activeSources.clear();
    if (this.ctx) {
      this.nextStartTime = this.ctx.currentTime;
    }
    if (this.isSpeaking) {
      this.isSpeaking = false;
      this.onSpeakingChange?.(false);
    }
  }

  getVisualizerLevels(barCount = 24) {
    if (!this.analyser || !this.freqData || !this.isSpeaking) {
      return new Array(barCount).fill(0);
    }
    this.analyser.getByteFrequencyData(this.freqData);
    const result = [];
    const usableBins = Math.min(this.freqData.length, 36);
    for (let i = 0; i < barCount; i++) {
      const binIndex = Math.floor((i / barCount) * usableBins);
      result.push(this.freqData[binIndex] / 255);
    }
    return result;
  }

  async close() {
    this.interrupt();
    try {
      this.setLipsyncNode(null);
      this.highpassNode?.disconnect();
      this.voiceCompressor?.disconnect();
      this.analyser?.disconnect();
      this.gainNode?.disconnect();
      this.peakLimiter?.disconnect();
    } catch {
      // ignore
    }
    if (this.ownsCtx && this.ctx && this.ctx.state !== 'closed') {
      await this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.inputNode = null;
    this.highpassNode = null;
    this.voiceCompressor = null;
    this.analyser = null;
    this.gainNode = null;
    this.peakLimiter = null;
    this.lipsyncNode = null;
  }
}

/**
 * WebSocket client for Google Gemini Live API (BidiGenerateContent)
 * with noise-resilient VAD tuning, audioStreamEnd signaling, and Native Tool Calling.
 */
export class GeminiLiveClient {
  constructor(callbacks = {}) {
    this.ws = null;
    this.callbacks = callbacks;
    this.isSetupComplete = false;
    this.closedByUser = false;
    this.activeModel = '';
    this.resumptionHandle = null;
    this.resumptionUpdatedAt = 0;
    this.resumptionModel = '';
    this.nonBlockingTools = false;
    this.supportsToolScheduling = false;
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.isSetupComplete);
  }

  connect({
    apiKey,
    model,
    voiceName,
    systemInstruction,
    tools = [],
    strictNoiseGuard = false,
    silenceDurationMs = 2400,
    resumptionHandle = null,
    customVocabulary = [],
    nonBlockingTools = false,
    supportsToolScheduling = false,
    manualActivity = false,
  }) {
    return new Promise((resolve, reject) => {
      // Cleanly close any previous socket without triggering stale close callbacks
      if (this.ws) {
        const old = this.ws;
        this.ws = null;
        old.onopen = old.onmessage = old.onerror = old.onclose = null;
        try {
          old.close(1000, 'Reconnecting');
        } catch {
          // ignore
        }
      }

      this.closedByUser = false;
      this.isSetupComplete = false;
      this.activeModel = String(model || '').replace(/^models\//, '');
      this.nonBlockingTools = Boolean(nonBlockingTools);
      this.supportsToolScheduling = Boolean(supportsToolScheduling);
      this.manualActivity = Boolean(manualActivity);
      this.activityOpen = false;

      const cleanKey = apiKey.trim();
      const modelPath = model.startsWith('models/') ? model : `models/${model}`;
      const url = `${WS_BASE}?key=${encodeURIComponent(cleanKey)}`;
      const clampedSilenceMs = Math.max(1000, Math.min(4500, Number(silenceDurationMs) || 2400));

      let settled = false;
      const ws = new WebSocket(url);
      // ArrayBuffer frames decode synchronously, so audio chunks are always handled strictly in order
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const setupTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          const err = new Error('Gemini Live 세션 응답 시간이 초과되었습니다. API 키와 모델 이름을 확인해 주세요.');
          err.code = 408;
          reject(err);
        }
      }, 15000);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        const setupObj = {
          model: modelPath,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voiceName || 'Aoede',
                },
              },
            },
          },
          systemInstruction: {
            parts: [{ text: systemInstruction }],
          },
          // AI voice engine: the on-device Silero + Smart Turn detector sends activityStart/activityEnd
          // itself, so the server never ends the child's turn on a thinking pause.
          realtimeInputConfig: manualActivity
            ? {
                automaticActivityDetection: { disabled: true },
                activityHandling: strictNoiseGuard ? 'NO_INTERRUPTION' : 'START_OF_ACTIVITY_INTERRUPTS',
              }
            : {
                automaticActivityDetection: {
                  startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
                  endOfSpeechSensitivity: 'END_SENSITIVITY_LOW',
                  prefixPaddingMs: 300,
                  silenceDurationMs: clampedSilenceMs,
                },
                activityHandling: strictNoiseGuard ? 'NO_INTERRUPTION' : 'START_OF_ACTIVITY_INTERRUPTS',
              },
          sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
          // Keeps roughly the last 8-10 minutes of the lesson in the tutor's working memory
          // (24k/12k made the teacher forget corrections from a few minutes earlier).
          contextWindowCompression: {
            triggerTokens: '32000',
            slidingWindow: {
              targetTokens: '16000',
            },
          },
          inputAudioTranscription:
            Array.isArray(customVocabulary) && customVocabulary.length > 0
              ? { customVocabulary: customVocabulary.slice(0, 100) }
              : {},
          outputAudioTranscription: {},
        };

        if (Array.isArray(tools) && tools.length > 0) {
          setupObj.tools = tools;
        }

        ws.send(JSON.stringify({ setup: setupObj }));
      };

      ws.onmessage = async (event) => {
        if (this.ws !== ws) return;
        try {
          let rawText = '';
          if (typeof event.data === 'string') {
            rawText = event.data;
          } else if (event.data instanceof Blob) {
            rawText = await event.data.text();
          } else if (event.data instanceof ArrayBuffer) {
            rawText = new TextDecoder().decode(event.data);
          } else {
            return;
          }

          const msg = JSON.parse(rawText);

          if (msg.setupComplete !== undefined || msg.setup_complete !== undefined) {
            this.isSetupComplete = true;
            if (!settled) {
              settled = true;
              clearTimeout(setupTimeout);
              resolve();
            }
            this.callbacks.onSetupComplete?.();
            return;
          }

          // Track session resumption token for seamless 10-min / Wi-Fi reconnects
          const sru = msg.sessionResumptionUpdate || msg.session_resumption_update;
          if (sru) {
            const nextHandle = sru.newHandle || sru.new_handle;
            if (nextHandle) {
              this.resumptionHandle = nextHandle;
              this.resumptionUpdatedAt = Date.now();
              this.resumptionModel = this.activeModel;
              this.callbacks.onResumptionUpdate?.(nextHandle, Boolean(sru.resumable));
            }
          }

          // Server proactive disconnect warning (~60s before 10-min limit)
          const goAway = msg.goAway || msg.go_away;
          if (goAway) {
            this.callbacks.onGoAway?.(goAway);
          }

          // Native Tool Calls
          const tc = msg.toolCall || msg.tool_call;
          if (tc) {
            const calls = tc.functionCalls || tc.function_calls || [];
            if (calls.length > 0) {
              const responses = [];
              for (const fnCall of calls) {
                let result = { ok: true };
                try {
                  if (this.callbacks.onToolCall) {
                    const out = await this.callbacks.onToolCall(fnCall);
                    if (out && typeof out === 'object') result = out;
                  }
                } catch (toolErr) {
                  result = { ok: false, error: toolErr.message };
                }
                const requestedScheduling =
                  result && typeof result.scheduling === 'string' ? result.scheduling : null;
                let cleanResponse = result;
                if (result && 'scheduling' in result) {
                  const { scheduling, ...rest } = result;
                  cleanResponse = rest;
                }
                const fnResp = {
                  id: fnCall.id,
                  name: fnCall.name,
                  response: cleanResponse,
                };
                if (this.supportsToolScheduling) {
                  // Gemini 3.8 Live defaults omitted scheduling to WHEN_IDLE (forcing an extra spoken turn!).
                  // Explicitly set SILENT on FunctionResponse.scheduling unless a tool (e.g. turn_textbook_page) asks for WHEN_IDLE.
                  fnResp.scheduling = requestedScheduling || 'SILENT';
                }
                responses.push(fnResp);
              }
              this.sendToolResponses(responses);
            }
            return;
          }

          const sc = msg.serverContent || msg.server_content;
          if (!sc) return;

          if (sc.interrupted) {
            this.callbacks.onInterrupted?.();
          }

          const inTrans = sc.inputTranscription || sc.input_transcription;
          if (inTrans && typeof inTrans.text === 'string' && inTrans.text.length > 0) {
            this.callbacks.onInputTranscription?.(inTrans.text);
          }

          const outTrans = sc.outputTranscription || sc.output_transcription;
          if (outTrans && typeof outTrans.text === 'string' && outTrans.text.length > 0) {
            this.callbacks.onOutputTranscription?.(outTrans.text);
          }

          const modelTurn = sc.modelTurn || sc.model_turn;
          if (modelTurn && Array.isArray(modelTurn.parts)) {
            for (const part of modelTurn.parts) {
              const inline = part.inlineData || part.inline_data;
              if (inline && inline.data) {
                const mime = inline.mimeType || inline.mime_type || 'audio/pcm;rate=24000';
                if (mime.startsWith('audio/pcm')) {
                  const rateMatch = mime.match(/rate=(\d+)/i);
                  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
                  this.callbacks.onAudioChunk?.(inline.data, sampleRate);
                }
              }
            }
          }

          if (sc.turnComplete || sc.turn_complete) {
            this.callbacks.onTurnComplete?.();
          }
        } catch (err) {
          console.error('Failed to parse Gemini Live message:', err);
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        if (!settled) {
          settled = true;
          clearTimeout(setupTimeout);
          const err = new Error('Gemini Live WebSocket 연결에 실패했습니다. 네트워크 또는 API 키를 확인해 주세요.');
          err.code = 1006;
          reject(err);
        } else {
          this.callbacks.onError?.(new Error('실시간 연결 중 네트워크 오류가 발생했습니다.'));
        }
      };

      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        clearTimeout(setupTimeout);
        this.isSetupComplete = false;
        this.activityOpen = false;
        const reasonStr = ev.reason || '';
        const reasonText = reasonStr ? ` (${reasonStr})` : '';
        if (!settled) {
          settled = true;
          const isDepleted = /prepayment|credits are depleted|billing|billi/i.test(reasonStr);
          const friendlyMsg = isDepleted
            ? `AI Studio 선불 크레딧 잔액이 0원이라 연결이 차단되었습니다 [코드 ${ev.code}]. 무료로 사용하시려면 https://ai.studio/projects 에서 결제가 연결되지 않은 새 프로젝트로 무료 API 키를 발급해 부모 관리에 입력해 주세요.`
            : `연결이 종료되었습니다 [코드 ${ev.code}]${reasonText}. 선택한 Live 모델이 API 키에서 지원되는지 확인해 주세요.`;
          const err = new Error(friendlyMsg);
          err.code = ev.code;
          err.reason = reasonStr;
          reject(err);
          return;
        }
        this.callbacks.onClose?.({
          code: ev.code,
          reason: reasonStr,
          closedByUser: this.closedByUser,
        });
      };
    });
  }

  _safeSend(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  sendToolResponses(functionResponses) {
    this._safeSend({ toolResponse: { functionResponses } });
  }

  sendAudioPcmBuffer(arrayBuffer) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSetupComplete) return;
    // Skip frame if socket buffer is severely backed up (e.g. mobile Wi-Fi stall)
    if (this.ws.bufferedAmount > 256 * 1024) return;
    const base64 = arrayBufferToBase64(arrayBuffer);
    this._safeSend({
      realtimeInput: {
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: base64,
        },
      },
    });
  }

  sendActivityStart() {
    if (!this.manualActivity || this.activityOpen || !this.isSetupComplete) return;
    if (this._safeSend({ realtimeInput: { activityStart: {} } })) {
      this.activityOpen = true;
      this.callbacks.onClientInputSent?.();
    }
  }

  sendActivityEnd() {
    if (!this.manualActivity || !this.activityOpen) return;
    this.activityOpen = false;
    if (!this.isSetupComplete) return;
    this._safeSend({ realtimeInput: { activityEnd: {} } });
  }

  sendAudioStreamEnd() {
    if (this.manualActivity || !this.isSetupComplete) return; // turn boundaries are explicit in manual mode
    this._safeSend({
      realtimeInput: {
        audioStreamEnd: true,
      },
    });
  }

  sendVideoFrameBase64(jpegBase64) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSetupComplete) return;
    // Backpressure guard: drop video frame whenever WebSocket send queue is busy (prevents iPad 1011 stalls)
    if (this.ws.bufferedAmount > 96 * 1024) return;
    this._safeSend({
      realtimeInput: {
        video: {
          mimeType: 'image/jpeg',
          data: jpegBase64,
        },
      },
    });
  }

  sendTextTurn(text, { forceTurn = false } = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSetupComplete) return;
    this.callbacks.onClientInputSent?.();
    // CRITICAL: When automaticActivityDetection is disabled (manualActivity=true for Silero VAD + Smart Turn),
    // Google Live API does NOT treat bare realtimeInput.text as user activity (so opening greetings & cues
    // sit silently until the child speaks!). Likewise, opening greetings / stuck-turn rescues with forceTurn=true
    // should use clientContent(turnComplete: true) so Gemini 3.8 Live proactive audio never skips them.
    const isLegacy25 = /2\.5|native-audio/.test(this.activeModel);
    const is31Flash = /3\.1-flash-live/.test(this.activeModel);

    if (this.manualActivity) {
      if (is31Flash && !forceTurn) {
        const openedHere = !this.activityOpen;
        if (openedHere) this._safeSend({ realtimeInput: { activityStart: {} } });
        this._safeSend({ realtimeInput: { text } });
        if (openedHere) this._safeSend({ realtimeInput: { activityEnd: {} } });
        return;
      }
      this._safeSend({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text }] }],
          turnComplete: true,
        },
      });
      return;
    }

    if (!isLegacy25 && !forceTurn) {
      this._safeSend({
        realtimeInput: {
          text,
        },
      });
      return;
    }

    this._safeSend({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      },
    });
  }

  disconnect() {
    this.closedByUser = true;
    this.isSetupComplete = false;
    this.activityOpen = false;
    this.resumptionHandle = null;
    this.resumptionModel = '';
    this.resumptionUpdatedAt = 0;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close(1000, 'User ended call');
      } catch {
        // ignore
      }
    }
  }
}
