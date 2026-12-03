// Opens the microphone at full 48 kHz quality. By default the voice goes out exactly as the mic
// hears it (noise: 'off'). With the filter on it runs through RNNoise (AI noise removal:
// keyboards, fans, background chatter) or the browser's own cleanup before it is sent.
import { RnnoiseWorkletNode, loadRnnoise } from '/vendor/noise-suppressor.js';

let wasm = null;
const workletReady = new WeakMap();

export const aiNoiseSupported = () =>
  typeof AudioWorkletNode !== 'undefined' && typeof WebAssembly !== 'undefined';

async function capture({ deviceId, noise }) {
  const clean = noise !== 'off';
  const base = {
    channelCount: 1,
    sampleRate: 48000,
    sampleSize: 16,
    // With the filter: echo removal, so people on speakers don't send everyone's voices back.
    // Without it, the voice is untouched (no echo removal, no noise removal, no volume levelling).
    echoCancellation: clean,
    // AI mode does its own noise removal; doing both makes voices sound thin.
    noiseSuppression: noise === 'browser',
    autoGainControl: clean,
  };
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: deviceId } } });
    } catch (err) {
      if (err.name !== 'OverconstrainedError' && err.name !== 'NotFoundError') throw err;
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: base });
}

/**
 * Returns { track, stream, ai, stop() }. `track` is what gets published.
 * ctx: the page's AudioContext (48 kHz).
 */
export async function openMic(ctx, opts) {
  const wantAi = opts.noise === 'ai' && aiNoiseSupported() && ctx?.sampleRate === 48000;
  const raw = await capture({ ...opts, noise: wantAi ? 'ai' : opts.noise === 'ai' ? 'browser' : opts.noise });
  const plain = () => ({
    track: raw.getAudioTracks()[0],
    stream: raw,
    ai: false,
    stop: () => raw.getTracks().forEach((t) => t.stop()),
  });
  if (!wantAi) return plain();

  try {
    wasm ||= loadRnnoise({ url: '/vendor/rnnoise.wasm', simdUrl: '/vendor/rnnoise_simd.wasm' });
    const wasmBinary = await wasm;
    if (!workletReady.has(ctx)) workletReady.set(ctx, ctx.audioWorklet.addModule('/vendor/rnnoise-worklet.js'));
    await workletReady.get(ctx);

    const source = ctx.createMediaStreamSource(raw);
    const denoise = new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary });
    denoise.channelCount = 1;
    denoise.channelCountMode = 'explicit';
    const out = ctx.createMediaStreamDestination();
    out.channelCount = 1;
    // Low-cut below the voice (like broadcast mics): removes electrical hum, desk thumps and rumble,
    // which the AI model leaves alone because they are steady tones.
    const lowCut = [80, 80].map((hz) => {
      const f = ctx.createBiquadFilter();
      f.type = 'highpass';
      f.frequency.value = hz;
      f.Q.value = 0.707;
      return f;
    });
    source.connect(lowCut[0]);
    lowCut[0].connect(lowCut[1]);
    lowCut[1].connect(denoise);
    denoise.connect(out);
    const track = out.stream.getAudioTracks()[0];
    return {
      track,
      stream: out.stream,
      ai: true,
      stop() {
        try { source.disconnect(); lowCut.forEach((f) => f.disconnect()); denoise.disconnect(); denoise.destroy(); } catch {}
        raw.getTracks().forEach((t) => t.stop());
        track.stop();
      },
    };
  } catch (err) {
    console.warn('AI noise removal unavailable, using browser processing', err);
    raw.getTracks().forEach((t) => t.stop());
    return openMic(ctx, { ...opts, noise: 'browser' });
  }
}
