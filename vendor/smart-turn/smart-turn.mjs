// Vendored from @micdrop/smart-turn@0.3.1 (MIT, (c) Godefroy de Compreignac) - https://github.com/Godefroy/micdrop/tree/main/packages/smart-turn
// Pure JS Whisper log-mel front end + SmartTurn streaming wrapper. The model itself (Smart Turn v3, BSD-2-Clause, Pipecat/Daily)
// is loaded at runtime from https://huggingface.co/pipecat-ai/smart-turn-v3 by js/voice-ai.js.
// src/fft.ts
var FFT = class _FFT {
  constructor(size) {
    this.size = size;
    // Radix 2 tables
    this.levels = 0;
    this.cos = new Float64Array(0);
    this.sin = new Float64Array(0);
    this.reversed = new Uint32Array(0);
    this.convolutionSize = 0;
    this.chirpRe = new Float64Array(0);
    this.chirpIm = new Float64Array(0);
    this.kernelRe = new Float64Array(0);
    this.kernelIm = new Float64Array(0);
    this.workRe = new Float64Array(0);
    this.workIm = new Float64Array(0);
    this.isPowerOfTwo = (size & size - 1) === 0;
    if (this.isPowerOfTwo) {
      this.prepareRadix2();
    } else {
      this.prepareBluestein();
    }
  }
  prepareRadix2() {
    const n = this.size;
    this.levels = Math.log2(n);
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos(2 * Math.PI * i / n);
      this.sin[i] = Math.sin(2 * Math.PI * i / n);
    }
    this.reversed = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let value = i;
      let bits = 0;
      for (let level = 0; level < this.levels; level++) {
        bits = bits << 1 | value & 1;
        value >>= 1;
      }
      this.reversed[i] = bits;
    }
  }
  prepareBluestein() {
    const n = this.size;
    let m = 1;
    while (m < 2 * n - 1) m *= 2;
    this.convolutionSize = m;
    this.inner = new _FFT(m);
    this.chirpRe = new Float64Array(n);
    this.chirpIm = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const angle = -Math.PI * (i * i % (2 * n)) / n;
      this.chirpRe[i] = Math.cos(angle);
      this.chirpIm[i] = Math.sin(angle);
    }
    const kernelRe = new Float64Array(m);
    const kernelIm = new Float64Array(m);
    kernelRe[0] = this.chirpRe[0];
    kernelIm[0] = -this.chirpIm[0];
    for (let i = 1; i < n; i++) {
      kernelRe[i] = kernelRe[m - i] = this.chirpRe[i];
      kernelIm[i] = kernelIm[m - i] = -this.chirpIm[i];
    }
    this.inner.transform(kernelRe, kernelIm);
    this.kernelRe = kernelRe;
    this.kernelIm = kernelIm;
    this.workRe = new Float64Array(m);
    this.workIm = new Float64Array(m);
  }
  /**
   * Transforms in place
   * @param re - Real parts, `size` of them
   * @param im - Imaginary parts, `size` of them
   * @param inverse - Run the inverse transform, without the 1/size scaling
   */
  transform(re, im, inverse = false) {
    if (this.isPowerOfTwo) {
      this.transformRadix2(re, im, inverse);
    } else {
      this.transformBluestein(re, im);
    }
  }
  transformRadix2(re, im, inverse) {
    const n = this.size;
    const { reversed, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = reversed[i];
      if (j > i) {
        let swap = re[i];
        re[i] = re[j];
        re[j] = swap;
        swap = im[i];
        im[i] = im[j];
        im[j] = swap;
      }
    }
    const direction = inverse ? 1 : -1;
    for (let width = 2; width <= n; width *= 2) {
      const half = width / 2;
      const step = n / width;
      for (let start = 0; start < n; start += width) {
        for (let i = start, k = 0; i < start + half; i++, k += step) {
          const c = cos[k];
          const s = direction * sin[k];
          const partner = i + half;
          const productRe = re[partner] * c - im[partner] * s;
          const productIm = re[partner] * s + im[partner] * c;
          re[partner] = re[i] - productRe;
          im[partner] = im[i] - productIm;
          re[i] += productRe;
          im[i] += productIm;
        }
      }
    }
  }
  transformBluestein(re, im) {
    const n = this.size;
    const m = this.convolutionSize;
    const { workRe, workIm, kernelRe, kernelIm, chirpRe, chirpIm } = this;
    workRe.fill(0);
    workIm.fill(0);
    for (let i = 0; i < n; i++) {
      workRe[i] = re[i] * chirpRe[i] - im[i] * chirpIm[i];
      workIm[i] = re[i] * chirpIm[i] + im[i] * chirpRe[i];
    }
    this.inner.transform(workRe, workIm);
    for (let i = 0; i < m; i++) {
      const productRe = workRe[i] * kernelRe[i] - workIm[i] * kernelIm[i];
      const productIm = workRe[i] * kernelIm[i] + workIm[i] * kernelRe[i];
      workRe[i] = productRe;
      workIm[i] = productIm;
    }
    this.inner.transform(workRe, workIm, true);
    for (let i = 0; i < n; i++) {
      const valueRe = workRe[i] / m;
      const valueIm = workIm[i] / m;
      re[i] = valueRe * chirpRe[i] - valueIm * chirpIm[i];
      im[i] = valueRe * chirpIm[i] + valueIm * chirpRe[i];
    }
  }
};

// src/mel.ts
var SAMPLE_RATE = 16e3;
var WINDOW_SECONDS = 8;
var WINDOW_SAMPLES = SAMPLE_RATE * WINDOW_SECONDS;
var FRAME_SAMPLES = 400;
var HOP_SAMPLES = 160;
var MEL_BANDS = 80;
var MEL_FRAMES = WINDOW_SAMPLES / HOP_SAMPLES;
var SILENT_BAND = Math.log10(1e-30);
var SOUND_RANGE = 3;
var TAIL_FRAMES = 20;
var TRIM_FRAMES = 200;
var POWER_FLOOR = Math.log10(1e-10);
var hertzToMel = (hertz) => hertz >= 1e3 ? 15 + Math.log(hertz / 1e3) * (27 / Math.log(6.4)) : 3 * hertz / 200;
var melToHertz = (mel) => mel >= 15 ? 1e3 * Math.exp(Math.log(6.4) / 27 * (mel - 15)) : 200 * mel / 3;
function melFilterBank() {
  const bins = FRAME_SAMPLES / 2 + 1;
  const melMax = hertzToMel(8e3);
  const edges = new Float64Array(MEL_BANDS + 2);
  for (let i = 0; i < MEL_BANDS + 2; i++) {
    edges[i] = melToHertz(melMax * i / (MEL_BANDS + 1));
  }
  const binFrequencies = new Float64Array(bins);
  for (let i = 0; i < bins; i++) binFrequencies[i] = 8e3 * i / (bins - 1);
  const bands = [];
  for (let band = 0; band < MEL_BANDS; band++) {
    const left = edges[band];
    const center = edges[band + 1];
    const right = edges[band + 2];
    const normalisation = 2 / (right - left);
    const weights = [];
    let start = -1;
    for (let bin = 0; bin < bins; bin++) {
      const rising = (binFrequencies[bin] - left) / (center - left);
      const falling = (right - binFrequencies[bin]) / (right - center);
      const value = Math.min(rising, falling);
      if (value > 0) {
        if (start < 0) start = bin;
        weights.push(value * normalisation);
      } else if (start >= 0) {
        break;
      }
    }
    bands.push({
      start: start < 0 ? 0 : start,
      weights: Float64Array.from(weights)
    });
  }
  return bands;
}
function hannWindow() {
  const window = new Float64Array(FRAME_SAMPLES);
  for (let i = 0; i < FRAME_SAMPLES; i++) {
    window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / FRAME_SAMPLES);
  }
  return window;
}
var MelFrameScorer = class {
  constructor() {
    this.fft = new FFT(FRAME_SAMPLES);
    this.window = hannWindow();
    this.bands = melFilterBank();
    this.re = new Float64Array(FRAME_SAMPLES);
    this.im = new Float64Array(FRAME_SAMPLES);
    this.power = new Float64Array(FRAME_SAMPLES / 2 + 1);
  }
  /**
   * @param read - Gives the sample at position `index` of the frame
   * @param output - Where the bands are written
   * @param stride - Distance between two bands in `output`
   * @param offset - Position of this frame inside `output`
   */
  score(read, output, stride, offset) {
    const { re, im, window, bands, power, fft } = this;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      re[i] = read(i) * window[i];
      im[i] = 0;
    }
    fft.transform(re, im);
    const bins = FRAME_SAMPLES / 2 + 1;
    for (let bin = 0; bin < bins; bin++) {
      power[bin] = re[bin] * re[bin] + im[bin] * im[bin];
    }
    for (let band = 0; band < MEL_BANDS; band++) {
      const { start, weights } = bands[band];
      let sum = 0;
      for (let i = 0; i < weights.length; i++) sum += weights[i] * power[start + i];
      output[band * stride + offset] = Math.log10(Math.max(sum, 1e-30));
    }
  }
};
function normaliseBands(bands, loudness, output) {
  const shift = -2 * Math.log10(loudness);
  let max = -Infinity;
  for (let i = 0; i < bands.length; i++) {
    const value = Math.max(bands[i] + shift, POWER_FLOOR);
    output[i] = value;
    if (value > max) max = value;
  }
  const floor = max - 8;
  for (let i = 0; i < output.length; i++) {
    output[i] = (Math.max(output[i], floor) + 4) / 4;
  }
}

// src/features.ts
var RING_FRAMES = MEL_FRAMES + TRIM_FRAMES;
var RING_SAMPLES = WINDOW_SAMPLES + TRIM_FRAMES * HOP_SAMPLES;
function extractFeatures(samples) {
  const window = new Float64Array(WINDOW_SAMPLES);
  if (samples.length >= WINDOW_SAMPLES) {
    for (let i = 0; i < WINDOW_SAMPLES; i++) {
      window[i] = samples[samples.length - WINDOW_SAMPLES + i];
    }
  } else {
    const offset = WINDOW_SAMPLES - samples.length;
    for (let i = 0; i < samples.length; i++) window[offset + i] = samples[i];
  }
  let mean = 0;
  for (let i = 0; i < WINDOW_SAMPLES; i++) mean += window[i];
  mean /= WINDOW_SAMPLES;
  let variance = 0;
  for (let i = 0; i < WINDOW_SAMPLES; i++) {
    const deviation = window[i] - mean;
    variance += deviation * deviation;
  }
  variance /= WINDOW_SAMPLES;
  const scale = 1 / Math.sqrt(variance + 1e-7);
  for (let i = 0; i < WINDOW_SAMPLES; i++) window[i] = (window[i] - mean) * scale;
  const half = FRAME_SAMPLES / 2;
  const padded = new Float64Array(WINDOW_SAMPLES + FRAME_SAMPLES);
  for (let i = 0; i < WINDOW_SAMPLES; i++) padded[half + i] = window[i];
  for (let i = 0; i < half; i++) {
    padded[half - 1 - i] = window[i + 1];
    padded[half + WINDOW_SAMPLES + i] = window[WINDOW_SAMPLES - 2 - i];
  }
  const scorer = new MelFrameScorer();
  const bands = new Float64Array(MEL_BANDS * MEL_FRAMES);
  for (let frame = 0; frame < MEL_FRAMES; frame++) {
    const start = frame * HOP_SAMPLES;
    scorer.score((i) => padded[start + i], bands, MEL_FRAMES, frame);
  }
  const output = new Float32Array(MEL_BANDS * MEL_FRAMES);
  normaliseBands(bands, 1, output);
  return output;
}
var TurnFeatures = class {
  constructor() {
    this.scorer = new MelFrameScorer();
    this.bands = new Float64Array(MEL_BANDS * RING_FRAMES);
    /** How loud each frame was, to find where the speaker actually stopped */
    this.levels = new Float64Array(RING_FRAMES);
    this.samples = new Float64Array(RING_SAMPLES);
    this.ordered = new Float64Array(MEL_BANDS * MEL_FRAMES);
    this.output = new Float32Array(MEL_BANDS * MEL_FRAMES);
    /** Frames produced since the turn started */
    this.frames = 0;
    /** Samples received since the turn started */
    this.written = 0;
    /** Sum of the samples still inside the ring, to know where zero sits */
    this.sum = 0;
    /** Position of the next frame, half a frame ahead of its centre */
    this.nextFrame = FRAME_SAMPLES / 2;
    this.reset();
  }
  /** Starts a new turn, forgetting everything that came before it */
  reset() {
    this.bands.fill(SILENT_BAND);
    this.levels.fill(-Infinity);
    this.samples.fill(0);
    this.frames = 0;
    this.written = 0;
    this.sum = 0;
    this.nextFrame = FRAME_SAMPLES / 2;
  }
  /** How much audio this turn holds, in seconds, up to the eight second window */
  get seconds() {
    return Math.min(this.written, WINDOW_SAMPLES) / 16e3;
  }
  /**
   * Feeds the audio captured since the last call
   * @param chunk - Mono 16 kHz samples, in the -1..1 range
   */
  push(chunk) {
    for (let i = 0; i < chunk.length; i++) {
      const slot = this.written % RING_SAMPLES;
      this.sum += chunk[i] - this.samples[slot];
      this.samples[slot] = chunk[i];
      this.written++;
      if (this.written === this.nextFrame) {
        this.addFrame();
        this.nextFrame += HOP_SAMPLES;
      }
    }
  }
  addFrame() {
    const { samples, written } = this;
    const start = written - FRAME_SAMPLES;
    const middle = this.sum / RING_SAMPLES;
    const read = (i) => {
      const index = start + i;
      return index < 0 ? 0 : samples[index % RING_SAMPLES] - middle;
    };
    const slot = this.frames % RING_FRAMES;
    this.scorer.score(read, this.bands, RING_FRAMES, slot);
    let energy = 0;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const sample = read(i);
      energy += sample * sample;
    }
    this.levels[slot] = Math.log10(Math.max(energy / FRAME_SAMPLES, 1e-12));
    this.frames++;
  }
  /**
   * Reads the features of the turn so far.
   *
   * The window stops shortly after the last word rather than at the last
   * sample, so however long the voice detector took to call the turn over, the
   * model reads the same sentence.
   */
  read() {
    const { samples, bands, levels, ordered, output } = this;
    const newest = this.frames - 1;
    if (newest < 0) {
      normaliseBands(ordered.fill(SILENT_BAND), 1, output);
      return output;
    }
    const oldest = Math.max(0, this.frames - RING_FRAMES);
    let loudest = -Infinity;
    for (let f = oldest; f <= newest; f++) {
      const level = levels[f % RING_FRAMES];
      if (level > loudest) loudest = level;
    }
    const floor = loudest - SOUND_RANGE;
    let lastSound = newest;
    while (lastSound > oldest && levels[lastSound % RING_FRAMES] < floor) {
      lastSound--;
    }
    const end = Math.min(newest, lastSound + TAIL_FRAMES);
    for (let band = 0; band < MEL_BANDS; band++) {
      const row = band * RING_FRAMES;
      for (let i = 0; i < MEL_FRAMES; i++) {
        const frame = end - MEL_FRAMES + 1 + i;
        ordered[band * MEL_FRAMES + i] = frame < 0 ? SILENT_BAND : bands[row + frame % RING_FRAMES];
      }
    }
    const endSample = (end + 1) * HOP_SAMPLES;
    const from = Math.max(0, endSample - WINDOW_SAMPLES);
    const heard = endSample - from;
    let mean = 0;
    for (let i = from; i < endSample; i++) mean += samples[i % RING_SAMPLES];
    mean /= WINDOW_SAMPLES;
    let variance = 0;
    for (let i = from; i < endSample; i++) {
      const deviation = samples[i % RING_SAMPLES] - mean;
      variance += deviation * deviation;
    }
    variance = (variance + (WINDOW_SAMPLES - heard) * mean * mean) / WINDOW_SAMPLES;
    normaliseBands(ordered, Math.sqrt(variance + 1e-7), output);
    return output;
  }
};

// src/model.ts
var globalScope = globalThis;
function setSmartTurnModelLoader(next) {
  globalScope.micdropSmartTurnLoader = next;
}
async function loadSmartTurnModel() {
  const loader = globalScope.micdropSmartTurnLoader;
  if (!loader) {
    throw new Error(
      "No Smart Turn model. Add `import '@micdrop/smart-turn/web'` in a browser or `import '@micdrop/smart-turn/node'` on a server, or pass your own model to the SmartTurn constructor."
    );
  }
  return loader();
}
var FEATURE_SHAPE = [1, MEL_BANDS, MEL_FRAMES];

// src/queue.ts
var globalScope2 = globalThis;
function queueOnnxRun(run) {
  const started = (globalScope2.micdropOnnxQueue ?? Promise.resolve()).then(
    run,
    run
  );
  globalScope2.micdropOnnxQueue = started.catch(() => void 0);
  return started;
}

// src/SmartTurn.ts
var DEFAULT_SMART_TURN_OPTIONS = {
  threshold: 0.5
};
var SmartTurn = class {
  constructor(options = {}) {
    this.features = new TurnFeatures();
    const { model, ...rest } = options;
    this.options = { ...DEFAULT_SMART_TURN_OPTIONS, ...rest };
    this.state = model ? { status: "loaded", model, owned: false } : { status: "unloaded" };
  }
  /**
   * Changes some of the options, leaving the others alone
   * @param options - The options to change
   */
  setOptions(options) {
    this.options = { ...this.options, ...options };
  }
  /** Puts every option back to what it started with */
  resetOptions() {
    this.options = { ...DEFAULT_SMART_TURN_OPTIONS };
  }
  /** How much of the current turn the model will look at, in seconds */
  get seconds() {
    return this.features.seconds;
  }
  /**
   * Loads the model ahead of time, so the first turn is as quick as the rest
   */
  async load() {
    await this.getModel();
  }
  /**
   * Feeds the audio captured since the last call
   * @param samples - Mono samples, in the -1..1 range
   * @param sampleRate - Rate of `samples`, resampled to 16 kHz when it differs
   */
  push(samples, sampleRate = SAMPLE_RATE) {
    this.features.push(
      sampleRate === SAMPLE_RATE ? samples : resample(samples, sampleRate)
    );
  }
  /** Starts a new turn, forgetting the previous one */
  reset() {
    this.features.reset();
  }
  /**
   * Asks whether the turn that was pushed so far is finished
   */
  async predict() {
    return this.run(this.features.read());
  }
  /**
   * Asks about a turn that is already in memory, without pushing it first
   * @param samples - Mono samples of the whole turn
   * @param sampleRate - Rate of `samples`, resampled to 16 kHz when it differs
   */
  async predictOnce(samples, sampleRate = SAMPLE_RATE) {
    const audio = sampleRate === SAMPLE_RATE ? samples : resample(samples, sampleRate);
    return this.run(extractFeatures(audio));
  }
  /**
   * Releases the runtime, and with it the memory the model holds. The next
   * turn loads it again. A model passed to the constructor belongs to the
   * caller, which releases it itself.
   */
  async release() {
    const state = this.state;
    if (state.status === "loaded" && !state.owned) return;
    this.state = { status: "unloaded" };
    if (state.status === "loaded") await state.model.release();
  }
  async run(features) {
    const model = await this.getModel();
    const start = Date.now();
    const probability = await model.predict(features);
    return {
      probability,
      complete: probability > this.options.threshold,
      duration: Date.now() - start
    };
  }
  getModel() {
    const state = this.state;
    if (state.status === "loaded") return Promise.resolve(state.model);
    if (state.status === "loading") return state.promise;
    const promise = loadSmartTurnModel().then(
      async (model) => {
        if (this.isLoading(promise)) {
          this.state = { status: "loaded", model, owned: true };
          return model;
        }
        await model.release();
        throw new Error("The Smart Turn model was released while it loaded");
      },
      (error) => {
        if (this.isLoading(promise)) this.state = { status: "unloaded" };
        throw error;
      }
    );
    this.state = { status: "loading", promise };
    return promise;
  }
  isLoading(promise) {
    return this.state.status === "loading" && this.state.promise === promise;
  }
};
function resample(input, inputRate) {
  if (input.length === 0) return input;
  const ratio = inputRate / SAMPLE_RATE;
  const length = Math.round(input.length / ratio);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const next = Math.min(index + 1, input.length - 1);
    const fraction = position - index;
    output[i] = input[index] * (1 - fraction) + input[next] * fraction;
  }
  return output;
}
export {
  DEFAULT_SMART_TURN_OPTIONS,
  FEATURE_SHAPE,
  FFT,
  FRAME_SAMPLES,
  HOP_SAMPLES,
  MEL_BANDS,
  MEL_FRAMES,
  MelFrameScorer,
  POWER_FLOOR,
  SAMPLE_RATE,
  SILENT_BAND,
  SOUND_RANGE,
  SmartTurn,
  TAIL_FRAMES,
  TRIM_FRAMES,
  TurnFeatures,
  WINDOW_SAMPLES,
  WINDOW_SECONDS,
  extractFeatures,
  hannWindow,
  loadSmartTurnModel,
  melFilterBank,
  normaliseBands,
  queueOnnxRun,
  setSmartTurnModelLoader
};
