import { makeTrack, AppError } from '../core/utils.js';

/**
 * Demo 音源：完全离线，用 Web Audio 合成三段小曲并编码为 WAV Blob。
 * 作用是在无网络、无本地文件时也能完整演示播放器能力。
 */

const SAMPLE_RATE = 22050;

const SPECS = [
  {
    id: 'aurora-drift',
    title: 'Aurora Drift',
    artist: 'Sonic Demo Lab',
    album: 'Synthetic Sketches',
    seconds: 16,
    bpm: 92,
    root: 57, // A3
    scale: [0, 2, 3, 5, 7, 8, 10],
    pattern: [0, 2, 4, 7, 4, 2, 9, 7],
    color: '#3a3a40',
  },
  {
    id: 'neon-pulse',
    title: 'Neon Pulse',
    artist: 'Sonic Demo Lab',
    album: 'Synthetic Sketches',
    seconds: 14,
    bpm: 124,
    root: 60, // C4
    scale: [0, 2, 4, 5, 7, 9, 11],
    pattern: [0, 4, 7, 9, 7, 4, 0, 2],
    color: '#6b6b73',
  },
  {
    id: 'quiet-orbit',
    title: 'Quiet Orbit',
    artist: 'Sonic Demo Lab',
    album: 'Synthetic Sketches',
    seconds: 18,
    bpm: 70,
    root: 53, // F3
    scale: [0, 2, 4, 5, 7, 9, 11],
    pattern: [0, 2, 4, 6, 4, 2, 0, -3],
    color: '#9a9aa2',
  },
];

const blobCache = new Map();

function encodeWav(samples) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] * 0.85));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

function synth(spec) {
  const total = Math.floor(spec.seconds * SAMPLE_RATE);
  const out = new Float32Array(total);
  const beat = 60 / spec.bpm;
  const step = beat / 2;
  const noteLen = step * 1.6;

  const addNote = (freq, startSec, lenSec, gain, wave = 'sine') => {
    const start = Math.floor(startSec * SAMPLE_RATE);
    const len = Math.min(Math.floor(lenSec * SAMPLE_RATE), total - start);
    if (len <= 0) return;
    const attack = Math.floor(SAMPLE_RATE * 0.006);
    for (let i = 0; i < len; i += 1) {
      const t = i / SAMPLE_RATE;
      const env = i < attack ? i / attack : Math.exp(-3.2 * (i - attack) / len);
      const phase = 2 * Math.PI * freq * t;
      let v = Math.sin(phase);
      if (wave === 'triangle') v = (2 / Math.PI) * Math.asin(Math.sin(phase));
      const idx = start + i;
      if (idx < total) out[idx] += v * env * gain;
    }
  };

  const steps = Math.floor(spec.seconds / step);
  for (let i = 0; i < steps; i += 1) {
    const deg = spec.pattern[i % spec.pattern.length];
    const idx = ((deg % spec.scale.length) + spec.scale.length) % spec.scale.length;
    const octave = Math.floor(deg / spec.scale.length);
    const semi = spec.scale[idx] + octave * 12;
    const freq = 440 * Math.pow(2, (spec.root + semi - 69) / 12);
    addNote(freq, i * step, noteLen, 0.22, 'sine');
    if (i % 4 === 0) {
      const bassFreq = 440 * Math.pow(2, (spec.root - 12 + spec.scale[0] - 69) / 12);
      addNote(bassFreq, i * step, noteLen * 1.8, 0.26, 'triangle');
    }
    if (i % 8 === 0 && spec.bpm > 100) {
      // 简单的节拍点
      addNote(180, i * step, 0.06, 0.12, 'sine');
    }
  }
  return encodeWav(out);
}

function specToTrack(spec) {
  return makeTrack({
    source: 'demo',
    sourceId: spec.id,
    title: spec.title,
    artist: spec.artist,
    album: spec.album,
    duration: spec.seconds,
    artwork: null,
  });
}

export const demoSource = {
  id: 'demo',
  name: '内置 Demo',
  requiresAuth: false,
  hint: '离线合成音源，用于演示播放能力',

  isReady() {
    return true;
  },

  async search(query, { signal } = {}) {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const q = String(query || '').trim().toLowerCase();
    const list = SPECS.map(specToTrack);
    if (!q) return list;
    return list.filter((t) =>
      `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(q));
  },

  async featured() {
    return SPECS.map(specToTrack);
  },

  async resolveUrl(track) {
    const spec = SPECS.find((s) => s.id === track.sourceId);
    if (!spec) throw new AppError('SOURCE_NOT_FOUND', '演示曲目不存在');
    if (!blobCache.has(spec.id)) {
      blobCache.set(spec.id, URL.createObjectURL(synth(spec)));
    }
    return blobCache.get(spec.id);
  },
};
