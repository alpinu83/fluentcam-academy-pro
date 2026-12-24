/**
 * FluentCam AI Voice Engine (100% on-device, free)
 *
 * 1. Silero VAD v5 (MIT) - neural speech detection every 32 ms. Hears soft / hesitant children's voices
 *    that a loudness gate misses, and ignores TV, clicks and hum that a loudness gate lets through.
 * 2. Smart Turn v3.2 (BSD-2, Pipecat/Daily) - semantic end-of-turn detection from the sound of the
 *    sentence. At each pause it decides "finished" (answer quickly) or "still thinking" (keep waiting).
 * 3. Runs on ONNX Runtime Web: Smart Turn on WebGPU when available (~25 ms), WebAssembly otherwise.
 *
 * The app sends Gemini Live explicit activityStart / activityEnd signals from this detector
 * (automatic server VAD disabled), so the child is never cut off mid-thought and the tutor answers
 * as soon as the sentence has landed.
 */
import { SmartTurn, setSmartTurnModelLoader, queueOnnxRun, FEATURE_SHAPE } from '../vendor/smart-turn/smart-turn.mjs';

const ORT_VERSION = '1.31.1';
const ORT_CDN = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const SILERO_URL = 'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.31/dist/silero_vad_v5.onnx';
const ST_BASE = 'https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main';
export const SMART_TURN_GPU_URL = `${ST_BASE}/smart-turn-v3.2-gpu.onnx`;
export const SMART_TURN_CPU_URL = `${ST_BASE}/smart-turn-v3.2-cpu.onnx`;

const FRAME = 512; // Silero v5 frame at 16 kHz (32 ms)
const FRAME_MS = 32;
const CONTEXT = 64;
const SLOW_SMART_TURN_MS = 350; // if Smart Turn is slower than this on a device, fall back to timed waiting
// ESL elementary-learner patience thresholds:
// Korean elementary students often pause 0.5-0.9s mid-sentence with flat/falling pitch to recall English words.
const SMART_PREDICT_SILENCE_MS = 480; // wait ~0.5s before checking end-of-turn so quick breaths never close early
const SMART_MIN_VOICED_MS = 380; // ignore tiny starts ("I...", "Um...") — always give them full patient wait
const SMART_FULL_VOICED_MS = 850; // full phrase/sentence threshold
const SMART_COMPLETE_PROB_FULL = 0.72; // confidence needed to close a full phrase promptly
const SMART_COMPLETE_PROB_SHORT = 0.82; // confidence needed to close a short 1-2 word reply promptly
// Only genuine mid-sentence cliffhangers (never complete short-answer endings like "Yes, I can" / "Yes, I am")
const INCOMPLETE_TRAILING_RE =
  /(?:[,…\-]|\.\.\.|\b(?:um+|uh+|erm+|hmm+|and|but|or|so|because|when|if|that|which|who|where|while|to|the|a|an|my|your|his|her|our|their|in|on|at|with|for|of|from|into|about))$/i;

export function hasIncompleteTrailingWord(text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  return INCOMPLETE_TRAILING_RE.test(clean);
}

let enginePromise = null;
let readyEngine = null;
let lastLoadError = '';

async function fetchBuffer(url) {
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`${url.split('/').pop()} 다운로드 실패 (${res.status})`);
  return res.arrayBuffer();
}

async function detectWebGpu() {
  try {
    if (typeof navigator === 'undefined' || !navigator.gpu) return false;
    // On iPadOS/iOS Safari, running fp32 WebGPU ONNX alongside 3D avatar + MediaPipe risks WebKit OOM tab reload.
    // The quantized int8 CPU WASM model is much smaller and rock-solid on iPad.
    const ua = navigator.userAgent || '';
    const isIos = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
    if (isIos) return false;
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function createEngine({ preferWebGpu = true } = {}) {
  const t0 = performance.now();
  const useGpu = preferWebGpu && (await detectWebGpu());
  const ortUrl = `${ORT_CDN}${useGpu ? 'ort.webgpu.min.mjs' : 'ort.wasm.min.mjs'}`;
  const ort = await import(/* @vite-ignore */ ortUrl);
  ort.env.wasm.wasmPaths = ORT_CDN;
  ort.env.wasm.numThreads = 1; // GitHub Pages is not cross-origin isolated
  ort.env.logLevel = 'error';

  const [sileroBuf, stBuf] = await Promise.all([
    fetchBuffer(SILERO_URL),
    fetchBuffer(useGpu ? SMART_TURN_GPU_URL : SMART_TURN_CPU_URL).catch(() => null),
  ]);
  const silero = await ort.InferenceSession.create(sileroBuf, { executionProviders: ['wasm'] });

  let stSession = null;
  let stProvider = null;
  let stModel = null;
  if (stBuf) {
    try {
      stSession = await ort.InferenceSession.create(stBuf, {
        executionProviders: [useGpu ? 'webgpu' : 'wasm'],
        graphOptimizationLevel: 'all',
      });
      stProvider = useGpu ? 'webgpu' : 'wasm';
      stModel = useGpu ? 'v3.2-gpu (fp32)' : 'v3.2-cpu (int8)';
    } catch (gpuErr) {
      if (useGpu) {
        // WebGPU present but unusable: fall back to the quantized CPU model on WebAssembly
        const cpuBuf = await fetchBuffer(SMART_TURN_CPU_URL);
        stSession = await ort.InferenceSession.create(cpuBuf, { executionProviders: ['wasm'] });
        stProvider = 'wasm';
        stModel = 'v3.2-cpu (int8)';
      } else {
        throw gpuErr;
      }
    }
  }

  const runSmartTurn = async (features) => {
    const out = await queueOnnxRun(() =>
      stSession.run({ input_features: new ort.Tensor('float32', features, [...FEATURE_SHAPE]) })
    );
    return Number(Object.values(out)[0].data[0]);
  };
  if (stSession) {
    setSmartTurnModelLoader(async () => ({ predict: runSmartTurn, release: async () => {} }));
  }

  const engine = {
    ort,
    silero,
    stSession,
    stProvider,
    stModel,
    useGpu,
    loadMs: 0,
    warmSileroMs: 0,
    warmSmartTurnMs: 0,
  };

  // Warm-up: the first run compiles kernels; measure the steady-state cost
  const vad = new SileroStream(engine);
  await vad.process(new Float32Array(FRAME));
  const s0 = performance.now();
  for (let i = 0; i < 5; i++) await vad.process(new Float32Array(FRAME));
  engine.warmSileroMs = (performance.now() - s0) / 5;
  if (stSession) {
    const st = new SmartTurn();
    await st.predictOnce(new Float32Array(16000), 16000);
    const s1 = performance.now();
    await st.predictOnce(new Float32Array(16000), 16000);
    engine.warmSmartTurnMs = performance.now() - s1;
  }
  engine.loadMs = Math.round(performance.now() - t0);
  return engine;
}

/** Starts (or reuses) loading the AI voice engine. Safe to call many times. */
export function loadVoiceAI(options) {
  if (readyEngine) return Promise.resolve(readyEngine);
  if (!enginePromise) {
    enginePromise = createEngine(options).then(
      (engine) => {
        readyEngine = engine;
        lastLoadError = '';
        return engine;
      },
      (err) => {
        enginePromise = null;
        lastLoadError = err?.message || String(err);
        throw err;
      }
    );
  }
  return enginePromise;
}

export function getReadyVoiceAI() {
  return readyEngine;
}

export function getVoiceAILoadError() {
  return lastLoadError;
}

/** Waits up to `ms` for the engine; resolves null if it is not ready in time (class starts in classic mode). */
export async function waitForVoiceAI(ms = 2500) {
  if (readyEngine) return readyEngine;
  const p = loadVoiceAI().catch(() => null);
  return Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);
}

/** Streaming Silero v5 with the 64-sample context window used by silero-vad's OnnxWrapper. */
export class SileroStream {
  constructor(engine) {
    this.engine = engine;
    this.reset();
  }

  reset() {
    const { ort } = this.engine;
    this.state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
    this.context = new Float32Array(CONTEXT);
    this.sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), [1]);
  }

  async process(frame) {
    const { ort, silero } = this.engine;
    const input = new Float32Array(CONTEXT + frame.length);
    input.set(this.context, 0);
    input.set(frame, CONTEXT);
    this.context = frame.slice(-CONTEXT);
    const out = await queueOnnxRun(() =>
      silero.run({ input: new ort.Tensor('float32', input, [1, input.length]), state: this.state, sr: this.sr })
    );
    this.state = out.stateN;
    return Number(out.output.data[0]);
  }
}

/** Offline helpers (benchmarks) */
export async function sileroProbabilities(engine, audio16k) {
  const vad = new SileroStream(engine);
  const probs = [];
  for (let i = 0; i + FRAME <= audio16k.length; i += FRAME) {
    probs.push(await vad.process(audio16k.subarray(i, i + FRAME)));
  }
  return probs;
}

export async function smartTurnOnce(engine, audio16k) {
  if (!engine?.stSession) return null;
  const st = new SmartTurn();
  const t = performance.now();
  const r = await st.predictOnce(audio16k, 16000);
  return { probability: r.probability, complete: r.complete, ms: performance.now() - t };
}

/**
 * Real-time turn taker fed with 100 ms Int16 chunks at 16 kHz from the capture worklet.
 *
 * callbacks:
 *  onSpeechStart()            -> app sends Gemini activityStart
 *  onAudio(int16Chunk, voiced) -> app streams the chunk to Gemini (only between start and end)
 *  onTurnEnd(info)            -> app sends Gemini activityEnd
 *  onPhase(phase)             -> 'idle' | 'speaking' | 'pause' | 'thinking' (UI badge)
 */
export class NeuralTurnTaker {
  constructor(engine, { sensitivity = 'medium', turnWaitMs = 2400, softwareEchoGuard = false, callbacks = {} } = {}) {
    this.engine = engine;
    this.vad = new SileroStream(engine);
    this.smartTurn = engine.stSession ? new SmartTurn() : null;
    this.cb = callbacks;
    this.tutorSpeaking = false;
    this.softwareEchoGuard = Boolean(softwareEchoGuard);
    this._queue = [];
    this._draining = false;
    this.frameBuf = new Float32Array(0);
    this.preRoll = [];
    this.setOptions({ sensitivity, turnWaitMs, softwareEchoGuard });
    this.stats = {
      engine: engine.stProvider ? `Silero + Smart Turn (${engine.stProvider})` : 'Silero only',
      provider: engine.stProvider || 'none',
      loadMs: engine.loadMs,
      sileroFrames: 0,
      sileroTotalMs: 0,
      smartTurnCalls: 0,
      smartTurnTotalMs: 0,
      smartTurnMaxMs: 0,
      smartComplete: 0,
      smartIncomplete: 0,
      turns: 0,
      endedBySmartTurn: 0,
      endedByTimeout: 0,
      endedByMaxLength: 0,
      shortTurns: 0,
      endSilenceTotalMs: 0,
      heldThroughPauses: 0,
      heldIncompleteText: 0,
      smartTurnDisabledSlow: false,
      droppedBacklogChunks: 0,
    };
    this._resetTurn();
  }

  setPartialTranscript(text) {
    this.partialTranscript = String(text || '').trim();
    if (this.smartVerdict === 'complete' && hasIncompleteTrailingWord(this.partialTranscript)) {
      this.smartVerdict = 'incomplete';
      this.stats.heldIncompleteText += 1;
    }
  }

  setOptions({ sensitivity, turnWaitMs, softwareEchoGuard }) {
    if (sensitivity) this.sensitivity = sensitivity;
    if (typeof softwareEchoGuard === 'boolean') this.softwareEchoGuard = softwareEchoGuard;
    if (Number.isFinite(turnWaitMs)) this.turnWaitMs = Math.max(1200, Math.min(4500, turnWaitMs));
    const p = {
      low: { pos: 0.42, onsetMs: 96 },
      medium: { pos: 0.48, onsetMs: 128 },
      high: { pos: 0.58, onsetMs: 192 },
    }[this.sensitivity] || { pos: 0.48, onsetMs: 128 };
    this.posThreshold = p.pos;
    // Keep negThreshold high enough that faint ambient hum cannot keep resetting silenceMs
    this.negThreshold = Math.max(0.28, p.pos - 0.14);
    this.onsetMs = p.onsetMs;
  }

  setTutorSpeaking(isSpeaking) {
    const next = Boolean(isSpeaking);
    this.tutorSpeaking = next;
    if (this.tutorSpeaking && this.softwareEchoGuard) {
      this._queue.length = 0;
      this.preRoll = [];
      this.posRunMs = 0;
      if (this.speaking) {
        // Tutor started speaking while echo guard mutes mic: abort suppressed turn cleanly
        // so injected silence never triggers a fake smart_complete / activityEnd mid-reply.
        this._resetTurn();
        this.lastSmartProb = null;
        this.smartTurn?.reset();
        this._phase('idle');
        this.cb.onTurnAborted?.();
      }
    }
  }

  _resetTurn() {
    this.speaking = false;
    this.posRunMs = 0;
    this.voicedMs = 0;
    this.silenceMs = 0;
    this.quietMs = 0; // time since the last clearly-voiced frame (guards against faint steady noise)
    this.turnMs = 0;
    this.predictedThisPause = false;
    this.smartVerdict = null; // 'complete' | 'uncertain' | 'incomplete' | null for the current pause
    this.partialTranscript = '';
    this.lastProb = 0;
    this.pauseCount = 0;
  }

  /** Drop the current turn without signalling (e.g. after a reconnect). */
  reset() {
    this._queue.length = 0;
    this._resetTurn();
    this.preRoll = [];
    this.frameBuf = new Float32Array(0);
    this.vad.reset();
    this.smartTurn?.reset();
    this._phase('idle');
  }

  pushChunk(int16) {
    // Skip queuing silent mic chunks while tutor echo guard is active (saves 100% of Silero ONNX CPU!)
    if (!this.speaking && this.tutorSpeaking && (this.softwareEchoGuard || this.sensitivity === 'high')) {
      this.posRunMs = 0;
      this.preRoll = [];
      return Promise.resolve();
    }
    // Real-time backpressure guard: never allow an unbounded backlog of 100ms chunks to build up
    // (previously caused 10-20s delayed tutor replies & freezes on busy devices).
    if (this._queue.length >= 4) {
      this._queue.shift();
      this.stats.droppedBacklogChunks += 1;
    }
    this._queue.push(int16.slice(0));
    if (!this._draining) {
      this._draining = true;
      this._drainQueue();
    }
    return Promise.resolve();
  }

  async _drainQueue() {
    try {
      while (this._queue.length > 0) {
        const next = this._queue.shift();
        await this._processChunk(next);
      }
    } catch (err) {
      console.warn('[voice-ai] chunk error', err);
      this.cb.onError?.(err);
    } finally {
      this._draining = false;
      if (this._queue.length > 0) {
        this._draining = true;
        this._drainQueue();
      }
    }
  }

  _phase(phase) {
    if (this.phaseName === phase) return;
    this.phaseName = phase;
    this.cb.onPhase?.(phase);
  }

  async _processChunk(int16) {
    if (!this.speaking && this.tutorSpeaking && (this.softwareEchoGuard || this.sensitivity === 'high')) {
      this.posRunMs = 0;
      this.preRoll = [];
      this._phase('idle');
      return;
    }
    const f32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) f32[i] = int16[i] / 32768;
    const merged = new Float32Array(this.frameBuf.length + f32.length);
    merged.set(this.frameBuf, 0);
    merged.set(f32, this.frameBuf.length);
    let offset = 0;
    let startedNow = false;
    let voicedInChunk = false;
    let ended = null;

    while (offset + FRAME <= merged.length) {
      const frame = merged.subarray(offset, offset + FRAME);
      offset += FRAME;
      const t = performance.now();
      const prob = await this.vad.process(frame);
      this.stats.sileroFrames += 1;
      this.stats.sileroTotalMs += performance.now() - t;
      this.lastProb = prob;

      if (!this.speaking) {
        const strictEcho = this.tutorSpeaking && (this.softwareEchoGuard || this.sensitivity === 'high');
        const pos = this.tutorSpeaking ? Math.max(0.85, this.posThreshold) : this.posThreshold;
        const onset = this.tutorSpeaking ? Math.max(320, this.onsetMs) : this.onsetMs;
        if (!strictEcho && prob >= pos) this.posRunMs += FRAME_MS;
        else if (strictEcho || prob < this.negThreshold) this.posRunMs = 0;
        if (this.posRunMs >= onset) {
          this.speaking = true;
          startedNow = true;
          this.voicedMs = this.posRunMs;
          this.silenceMs = 0;
          this.quietMs = 0;
          this.turnMs = 0;
          this.smartTurn?.reset();
          for (const pre of this.preRoll) this.smartTurn?.push(pre.f32, 16000);
        }
        continue;
      }

      // In a turn
      this.smartTurn?.push(frame.slice(0), 16000);
      this.turnMs += FRAME_MS;
      this.quietMs = prob >= this.posThreshold ? 0 : this.quietMs + FRAME_MS;
      if (this.quietMs >= this.turnWaitMs + 600) {
        // Faint room noise kept nudging the detector just above "silence": close the turn promptly
        ended = 'timeout_noise_floor';
        break;
      }
      if (prob >= this.negThreshold) {
        if (this.silenceMs >= 288) this.pauseCount += 1;
        this.silenceMs = 0;
        this.voicedMs += FRAME_MS;
        this.predictedThisPause = false;
        this.smartVerdict = null;
        voicedInChunk = true;
        continue;
      }
      this.silenceMs += FRAME_MS;

      if (this.smartTurn && !this.predictedThisPause && this.silenceMs >= SMART_PREDICT_SILENCE_MS && this.voicedMs >= SMART_MIN_VOICED_MS) {
        this.predictedThisPause = true;
        if (hasIncompleteTrailingWord(this.partialTranscript)) {
          // Child clearly ended on a mid-sentence word ("because...", "and...", "um...") -> keep waiting!
          this.smartVerdict = 'incomplete';
          this.stats.smartIncomplete += 1;
          this.stats.heldIncompleteText += 1;
        } else {
          this._phase('thinking');
          const t2 = performance.now();
          try {
            const r = await this.smartTurn.predict();
            const ms = performance.now() - t2;
            this.stats.smartTurnCalls += 1;
            this.stats.smartTurnTotalMs += ms;
            this.stats.smartTurnMaxMs = Math.max(this.stats.smartTurnMaxMs, ms);
            const neededProb = this.voicedMs >= SMART_FULL_VOICED_MS ? SMART_COMPLETE_PROB_FULL : SMART_COMPLETE_PROB_SHORT;
            if (hasIncompleteTrailingWord(this.partialTranscript)) {
              this.smartVerdict = 'incomplete';
              this.stats.smartIncomplete += 1;
              this.stats.heldIncompleteText += 1;
            } else if (r.probability >= neededProb) {
              this.smartVerdict = 'complete';
              this.stats.smartComplete += 1;
            } else if (r.probability < 0.45) {
              this.smartVerdict = 'incomplete';
              this.stats.smartIncomplete += 1;
            } else {
              // Borderline 0.45..0.72 on an ESL child: wait turnWaitMs
              this.smartVerdict = 'uncertain';
              this.stats.smartIncomplete += 1;
            }
            this.lastSmartProb = r.probability;
            if (this.stats.smartTurnCalls >= 2 && this.stats.smartTurnTotalMs / this.stats.smartTurnCalls > SLOW_SMART_TURN_MS) {
              this.stats.smartTurnDisabledSlow = true;
              this.smartTurn = null; // too slow on this device: use timed waiting for the rest of the class
            }
          } catch (err) {
            console.warn('[voice-ai] smart turn failed', err);
            this.smartTurn = null;
          }
        }
      }

      const maxWait = this.turnWaitMs + 600;
      const completeSilenceMs =
        this.voicedMs >= SMART_FULL_VOICED_MS
          ? Math.max(700, Math.round(this.turnWaitMs * 0.35))
          : Math.max(950, Math.round(this.turnWaitMs * 0.48));
      if (this.smartVerdict === 'complete' && !hasIncompleteTrailingWord(this.partialTranscript) && this.silenceMs >= completeSilenceMs) {
        ended = 'smart_complete';
      } else if (this.smartVerdict === 'incomplete' && this.silenceMs >= maxWait) {
        ended = 'timeout_after_incomplete';
      } else if ((!this.smartVerdict || this.smartVerdict === 'uncertain') && this.silenceMs >= this.turnWaitMs) {
        ended = 'timeout';
      } else if (this.turnMs >= 20000) {
        ended = 'max_length';
      }
      if (ended) break;
      this._phase('pause');
    }
    this.frameBuf = merged.slice(offset);

    if (!this.speaking) {
      // Keep ~700 ms of audio before speech so soft initial consonants/syllables are never clipped
      this.preRoll.push({ i16: int16, f32 });
      if (this.preRoll.length > 7) this.preRoll.shift();
      this._phase('idle');
      return;
    }

    if (startedNow) {
      this._phase('speaking');
      this.cb.onSpeechStart?.();
      for (const pre of this.preRoll) this.cb.onAudio?.(pre.i16, false);
      this.preRoll = [];
    }
    this.cb.onAudio?.(int16, voicedInChunk || startedNow);
    if (voicedInChunk) this._phase('speaking');

    if (ended) {
      const info = {
        reason: ended,
        silenceMs: this.silenceMs,
        voicedMs: this.voicedMs,
        turnMs: this.turnMs,
        smartProbability: this.lastSmartProb ?? null,
        pauses: this.pauseCount,
      };
      this.stats.turns += 1;
      this.stats.endSilenceTotalMs += this.silenceMs;
      if (ended === 'smart_complete') this.stats.endedBySmartTurn += 1;
      else if (ended === 'max_length') this.stats.endedByMaxLength += 1;
      else this.stats.endedByTimeout += 1;
      if (this.pauseCount > 0) this.stats.heldThroughPauses += 1;
      if (this.voicedMs < 300) this.stats.shortTurns += 1;
      this._resetTurn();
      this.lastSmartProb = null;
      this._phase('idle');
      this.cb.onTurnEnd?.(info);
    }
  }

  getSummary() {
    const s = this.stats;
    return {
      engine: s.engine,
      provider: s.provider,
      loadMs: s.loadMs,
      sileroAvgMs: s.sileroFrames ? +(s.sileroTotalMs / s.sileroFrames).toFixed(2) : null,
      smartTurnAvgMs: s.smartTurnCalls ? Math.round(s.smartTurnTotalMs / s.smartTurnCalls) : null,
      smartTurnMaxMs: s.smartTurnCalls ? Math.round(s.smartTurnMaxMs) : null,
      smartTurnCalls: s.smartTurnCalls,
      smartComplete: s.smartComplete,
      smartIncomplete: s.smartIncomplete,
      turns: s.turns,
      endedBySmartTurn: s.endedBySmartTurn,
      endedByTimeout: s.endedByTimeout,
      endedByMaxLength: s.endedByMaxLength,
      heldThroughPauses: s.heldThroughPauses,
      heldIncompleteText: s.heldIncompleteText,
      shortTurns: s.shortTurns,
      avgEndSilenceMs: s.turns ? Math.round(s.endSilenceTotalMs / s.turns) : null,
      smartTurnDisabledSlow: s.smartTurnDisabledSlow,
    };
  }
}
