/**
 * Smart Voice-Band Noise Gate & 16kHz PCM Capture AudioWorkletProcessor
 *
 * Filters out non-speech background noises (room hum, desk thumps, keyboard taps,
 * faint breathing, and tutor speaker echo) so Gemini Live only reacts to genuine
 * spoken English from the child.
 */
class Pcm16kCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.chunkSamples = 1600; // 100ms at 16kHz
    this.outBuffer = new Int16Array(this.chunkSamples);
    this.outIndex = 0;
    this.resamplePhase = 0;
    this.prevSample = 0;
    this.resampleAccum = 0;
    this.resampleCount = 0;

    // 1st-order high-pass filter (~120 Hz cutoff) to remove AC hum & desk thumps
    const dt = 1 / sampleRate;
    const rc = 1 / (2 * Math.PI * 120);
    this.hpAlpha = rc / (rc + dt);
    this.hpPrevX = 0;
    this.hpPrevY = 0;

    // 2nd-order Butterworth anti-aliasing low-pass filter (~7200 Hz) before 16kHz downsampling.
    // Prevents high-frequency child sibilants (s/sh/th/f/t above 8kHz) from aliasing into speech mud.
    this.useAntiAlias = sampleRate > 16500;
    if (this.useAntiAlias) {
      const fc = Math.min(7200, sampleRate * 0.42);
      const w0 = (2 * Math.PI * fc) / sampleRate;
      const cosW0 = Math.cos(w0);
      const alpha = Math.sin(w0) / (2 * Math.SQRT1_2); // Butterworth Q = 0.7071
      const a0 = 1 + alpha;
      this.lpB0 = ((1 - cosW0) / 2) / a0;
      this.lpB1 = (1 - cosW0) / a0;
      this.lpB2 = ((1 - cosW0) / 2) / a0;
      this.lpA1 = (-2 * cosW0) / a0;
      this.lpA2 = (1 - alpha) / a0;
      this.lpX1 = 0;
      this.lpX2 = 0;
      this.lpY1 = 0;
      this.lpY2 = 0;
    }

    // Controls
    this.muted = false;
    this.pttMode = false;
    this.pttPressed = false;
    this.tutorSpeaking = false;
    this.softwareEchoGuard = false;
    this.adaptiveGain = false; // Speech-only software AGC (enabled when OS AGC is off in stable audio mode)
    this.agcGain = 1.15;
    this.agcNoiseFloor = 0.006;
    this.sensitivity = 'medium'; // 'low' | 'medium' | 'high'
    this.turnWaitMs = 2400; // Wait time before ending child's turn (default: patient 2.4s)

    // Voice activity gate state (per 100ms chunk)
    this.noiseFloor = 0.008;
    this.consecutiveSpeechChunks = 0;
    this.gateOpen = false;
    this.hangoverChunks = 0;
    this.preSpeechRing = []; // keeps last 3 chunks (300ms) so first syllable isn't clipped
    this.wasPttTransmitting = false;
    // AI voice engine mode: forward every 100 ms chunk to the main thread (Silero VAD decides there)
    this.rawMode = false;

    this.port.onmessage = (event) => {
      const d = event.data;
      if (!d) return;
      if (typeof d.muted === 'boolean') this.muted = d.muted;
      if (typeof d.rawMode === 'boolean') this.rawMode = d.rawMode;
      if (typeof d.softwareEchoGuard === 'boolean') this.softwareEchoGuard = d.softwareEchoGuard;
      if (typeof d.adaptiveGain === 'boolean') {
        this.adaptiveGain = d.adaptiveGain;
        if (!this.adaptiveGain) this.agcGain = 1.0;
      }
      if (typeof d.pttMode === 'boolean') {
        this.pttMode = d.pttMode;
        this.gateOpen = false;
        this.hangoverChunks = 0;
        this.consecutiveSpeechChunks = 0;
      }
      if (typeof d.pttPressed === 'boolean') {
        const was = this.pttPressed;
        this.pttPressed = d.pttPressed;
        if (was && !this.pttPressed && this.pttMode) {
          this.port.postMessage({ type: 'speechEnd', reason: 'pttRelease' });
        }
      }
      if (typeof d.tutorSpeaking === 'boolean') {
        const prev = this.tutorSpeaking;
        this.tutorSpeaking = d.tutorSpeaking;
        if (this.tutorSpeaking && this.softwareEchoGuard) {
          this.preSpeechRing = [];
        }
        // If tutor just started replying while we were only sitting in trailing pause hangover,
        // close the gate quietly without firing a stray speechEnd/audioStreamEnd.
        if (!prev && this.tutorSpeaking && this.gateOpen && this.consecutiveSpeechChunks === 0) {
          this.gateOpen = false;
          this.hangoverChunks = 0;
          this.port.postMessage({ type: 'speechEnd', reason: 'tutorStarted' });
        }
      }
      if (typeof d.sensitivity === 'string') {
        this.sensitivity = d.sensitivity;
      }
      if (typeof d.turnWaitMs === 'number' && Number.isFinite(d.turnWaitMs)) {
        this.turnWaitMs = Math.max(1000, Math.min(4500, d.turnWaitMs));
      }
    };
  }

  _getGateParams() {
    // Keep the audio gate open slightly past Gemini's silenceDurationMs (+150ms) so
    // mid-sentence thinking pauses are never cut off by a premature audioStreamEnd.
    const hangoverMax = Math.max(12, Math.round((this.turnWaitMs + 150) / 100));

    if (this.sensitivity === 'low') {
      // Quiet room: gentle filter
      return {
        minRms: 0.015,
        floorMult: 2.2,
        onsetChunks: 1,
        hangoverMax,
        echoMult: 1.8,
        blockWhileTutorSpeaks: this.softwareEchoGuard,
      };
    }
    if (this.sensitivity === 'high') {
      // Noisy living room: strict noise rejection + strong echo guard
      return {
        minRms: 0.036,
        floorMult: 3.4,
        onsetChunks: 2, // requires >= 200ms sustained speech (blocks clicks/taps/coughs)
        hangoverMax,
        echoMult: 3.2,
        blockWhileTutorSpeaks: true,
      };
    }
    // 'medium' (recommended home default)
    return {
      minRms: 0.024,
      floorMult: 2.7,
      onsetChunks: 2, // filters brief transient clicks/keyboard taps
      hangoverMax,
      echoMult: 2.6,
      blockWhileTutorSpeaks: this.softwareEchoGuard,
    };
  }

  _applyAdaptiveGain(int16Chunk, rawRms, zcr) {
    if (!this.adaptiveGain) return { chunk: int16Chunk, rms: rawRms };

    if (!this.tutorSpeaking && rawRms < Math.max(0.025, this.agcNoiseFloor * 1.9)) {
      this.agcNoiseFloor = Math.max(0.002, Math.min(0.03, this.agcNoiseFloor * 0.94 + rawRms * 0.06));
    }

    const isVoice =
      !this.tutorSpeaking &&
      rawRms > Math.max(0.011, this.agcNoiseFloor * 2.15) &&
      zcr >= 0.018 &&
      zcr <= 0.45;

    if (isVoice) {
      const desired = Math.max(0.75, Math.min(3.2, 0.11 / Math.max(0.01, rawRms)));
      const alpha = desired < this.agcGain ? 0.35 : 0.22;
      this.agcGain += (desired - this.agcGain) * alpha;
    } else {
      // Gently relax toward neutral during quiet frames so silence never stays pumped
      this.agcGain += (1.15 - this.agcGain) * 0.04;
    }

    const appliedGain = isVoice ? this.agcGain : Math.min(this.agcGain, 1.35);
    if (Math.abs(appliedGain - 1.0) < 0.02) {
      return { chunk: int16Chunk, rms: rawRms };
    }

    const out = new Int16Array(int16Chunk.length);
    let sumSq = 0;
    for (let i = 0; i < int16Chunk.length; i++) {
      let s = (int16Chunk[i] / 32768) * appliedGain;
      // Soft knee limiter above 0.85 prevents digital clipping on sudden loud words
      if (s > 0.85) s = 0.85 + 0.15 * Math.tanh((s - 0.85) / 0.15);
      else if (s < -0.85) s = -0.85 + 0.15 * Math.tanh((s + 0.85) / 0.15);
      sumSq += s * s;
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return { chunk: out, rms: Math.sqrt(sumSq / out.length) };
  }

  _emitChunk(int16Chunk) {
    // Analyze filtered 16kHz speech chunk (RMS + Zero-Crossing Rate)
    let sumSq = 0;
    let zeroCrossings = 0;
    let prevSign = int16Chunk[0] >= 0;
    for (let i = 0; i < int16Chunk.length; i++) {
      const f = int16Chunk[i] / 32768;
      sumSq += f * f;
      const sign = int16Chunk[i] >= 0;
      if (sign !== prevSign) {
        zeroCrossings++;
        prevSign = sign;
      }
    }
    const rawRms = Math.sqrt(sumSq / int16Chunk.length);
    const zcr = zeroCrossings / int16Chunk.length; // human speech typically 0.02 .. 0.38

    // AI voice engine: apply speech-only adaptive leveling so soft child voices stay clear for Silero + Gemini.
    // While muted or holding software echo guard during tutor speech, forward silence cleanly.
    if (this.rawMode && !this.pttMode) {
      const suppress = this.muted || (this.softwareEchoGuard && this.tutorSpeaking);
      if (suppress) {
        const silent = new Int16Array(int16Chunk.length);
        this.port.postMessage({ type: 'raw', buffer: silent.buffer, rms: 0 }, [silent.buffer]);
        return;
      }
      const leveled = this._applyAdaptiveGain(int16Chunk, rawRms, zcr);
      const copy = leveled.chunk === int16Chunk ? int16Chunk.slice(0) : leveled.chunk;
      this.port.postMessage({ type: 'raw', buffer: copy.buffer, rms: leveled.rms }, [copy.buffer]);
      return;
    }

    const leveled = this._applyAdaptiveGain(int16Chunk, rawRms, zcr);
    const rms = leveled.rms;
    int16Chunk = leveled.chunk;

    if (this.muted) {
      this.gateOpen = false;
      this.hangoverChunks = 0;
      this.consecutiveSpeechChunks = 0;
      this.port.postMessage({ type: 'level', rms: 0, gateOpen: false, inPause: false });
      return;
    }

    // Mode 1: Push-to-Talk (100% immune to ambient room noise)
    if (this.pttMode) {
      if (this.pttPressed) {
        this.wasPttTransmitting = true;
        const copy = int16Chunk.slice(0);
        this.port.postMessage(
          { type: 'pcm', buffer: copy.buffer, rms, gateOpen: true, inPause: false },
          [copy.buffer]
        );
      } else {
        if (this.wasPttTransmitting) {
          this.wasPttTransmitting = false;
          this.port.postMessage({ type: 'speechEnd', reason: 'pttRelease' });
        }
        this.port.postMessage({ type: 'level', rms, gateOpen: false, inPause: false });
      }
      return;
    }

    // Mode 2: Smart Adaptive Voice-Band Noise Gate with Patient Pause Hold
    const params = this._getGateParams();

    // If echo guard is active and AI tutor is speaking, hold mic cleanly & clear pre-speech ring
    if (this.tutorSpeaking && params.blockWhileTutorSpeaks) {
      this.consecutiveSpeechChunks = 0;
      this.preSpeechRing = [];
      if (this.gateOpen) {
        this.gateOpen = false;
        this.hangoverChunks = 0;
        this.port.postMessage({ type: 'speechEnd', reason: 'tutorStarted' });
      }
      this.port.postMessage({ type: 'level', rms: 0, gateOpen: false, inPause: false });
      return;
    }

    const baseThreshold = Math.max(params.minRms, this.noiseFloor * params.floorMult);
    // Hysteresis: once the child has already started speaking, allow slightly softer
    // mid-sentence words/hesitations without prematurely counting down the silence timer.
    const holdThreshold = this.gateOpen && !this.tutorSpeaking ? baseThreshold * 0.72 : baseThreshold;
    const activeThreshold = this.tutorSpeaking ? baseThreshold * params.echoMult : holdThreshold;
    const isVoiceLikeZcr = zcr >= 0.015 && zcr <= 0.42;
    const looksLikeSpeech = rms >= activeThreshold && isVoiceLikeZcr;

    if (looksLikeSpeech) {
      this.consecutiveSpeechChunks++;
      this.hangoverChunks = params.hangoverMax;
    } else {
      this.consecutiveSpeechChunks = 0;
      // Gently adapt ambient noise floor when room is quiet and tutor isn't talking
      if (!this.gateOpen && !this.tutorSpeaking) {
        const clampedFloor = Math.min(0.032, rms);
        this.noiseFloor = this.noiseFloor * 0.94 + clampedFloor * 0.06;
      }
    }

    if (!this.gateOpen) {
      // Store rolling 300ms pre-speech audio so onset syllable is preserved
      this.preSpeechRing.push(int16Chunk.slice(0));
      if (this.preSpeechRing.length > 3) this.preSpeechRing.shift();

      if (this.consecutiveSpeechChunks >= params.onsetChunks) {
        this.gateOpen = true;
        // Flush pre-speech ring buffer immediately
        for (const pre of this.preSpeechRing) {
          this.port.postMessage(
            { type: 'pcm', buffer: pre.buffer, rms, gateOpen: true, inPause: false },
            [pre.buffer]
          );
        }
        this.preSpeechRing = [];
      } else {
        // Gate closed: do NOT send ambient room noise to Gemini!
        this.port.postMessage({ type: 'level', rms, gateOpen: false, inPause: false });
      }
      return;
    }

    // Gate is currently open: stream speech + patient mid-sentence pause window
    const inPause = !looksLikeSpeech;
    const copy = int16Chunk.slice(0);
    this.port.postMessage(
      { type: 'pcm', buffer: copy.buffer, rms, gateOpen: true, inPause },
      [copy.buffer]
    );

    if (inPause) {
      this.hangoverChunks--;
      if (this.hangoverChunks <= 0) {
        this.gateOpen = false;
        this.consecutiveSpeechChunks = 0;
        this.port.postMessage({
          type: 'speechEnd',
          reason: this.tutorSpeaking ? 'tutorStarted' : 'silence',
        });
      }
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const raw = input[0];
    // 1. Apply 120Hz high-pass filter (removes AC hum & desk bumps)
    // 2. Apply 7.2kHz Butterworth anti-aliasing low-pass filter (preserves English consonants s/sh/th/f/t cleanly)
    // 3. Fractional area-averaging (box) downsampler -> 16000 Hz Int16 PCM (eliminates aliasing & phase drift)
    let hpPrevX = this.hpPrevX;
    let hpPrevY = this.hpPrevY;
    const hpA = this.hpAlpha;

    const useAA = this.useAntiAlias;
    let lpX1 = this.lpX1;
    let lpX2 = this.lpX2;
    let lpY1 = this.lpY1;
    let lpY2 = this.lpY2;
    const b0 = this.lpB0;
    const b1 = this.lpB1;
    const b2 = this.lpB2;
    const a1 = this.lpA1;
    const a2 = this.lpA2;

    const ratio = this.ratio;
    let accum = this.resampleAccum;
    let phase = this.resamplePhase;

    for (let i = 0; i < raw.length; i++) {
      const x = raw[i];
      const hp = hpA * (hpPrevY + x - hpPrevX);
      hpPrevX = x;
      hpPrevY = hp;

      let s = hp;
      if (useAA) {
        s = b0 * hp + b1 * lpX1 + b2 * lpX2 - a1 * lpY1 - a2 * lpY2;
        lpX2 = lpX1;
        lpX1 = hp;
        lpY2 = lpY1;
        lpY1 = s;
      }

      let remaining = 1.0;
      while (remaining > 0) {
        const space = ratio - phase;
        if (remaining < space) {
          accum += s * remaining;
          phase += remaining;
          remaining = 0;
        } else {
          accum += s * space;
          const avg = accum / ratio;
          const clamped = Math.max(-1, Math.min(1, avg));
          this.outBuffer[this.outIndex++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

          if (this.outIndex >= this.chunkSamples) {
            this._emitChunk(this.outBuffer);
            this.outIndex = 0;
          }
          accum = 0;
          phase = 0;
          remaining -= space;
        }
      }
    }

    this.hpPrevX = hpPrevX;
    this.hpPrevY = hpPrevY;
    if (useAA) {
      this.lpX1 = lpX1;
      this.lpX2 = lpX2;
      this.lpY1 = lpY1;
      this.lpY2 = lpY2;
    }
    this.resampleAccum = accum;
    this.resamplePhase = phase;

    return true;
  }
}

registerProcessor('pcm16k-capture-processor', Pcm16kCaptureProcessor);
