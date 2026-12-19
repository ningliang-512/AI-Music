/**
 * 0.21 逐字歌词解析（纯逻辑，Node 单测 test/test-lyrics-word.mjs）。
 * 只消费真实字时间，绝不按行时长均分伪造；校验失败的行降级为行级。
 *
 * 网易云 YRC（T0 探针 2026-12-19 公开样本无凭证实测）：
 *   /api/song/lyric/v1 响应 yrc.lyric，行 `[行起点ms,行时长ms](字起点ms,字时长ms,0)字…`
 *   制作信息行是 JSON `{"t":ms,"c":[{"tx":"…"}]}`，无字时间，按行级文本保留。
 *   旧接口 klyric 恒为空字符串，不用。
 * 波点/酷我 lrcx（同日探针）：行 `[mm:ss.xxx]<a,b>字<a,b>字…`，
 *   字起点相对行起点 ms = (a+b)/16，字时长 ms = (a-b)/16
 *   （由样本反推并以制作行等距校验：等距行起点增量恒定、时长恒定）。
 *
 * 输出行与 daily.parseLrc 同形扩展：{time(秒), text, words?:[{start,dur,text}]}
 * words 的 start/dur 为秒（绝对时间）。
 */

function validWords(words, lineStart, lineDur) {
  if (!words.length) return false;
  let prev = -Infinity;
  for (const w of words) {
    if (!Number.isFinite(w.start) || !Number.isFinite(w.dur)) return false;
    if (w.dur < 0) return false;
    if (w.start < lineStart - 0.001) return false;
    if (lineDur > 0 && w.start + w.dur > lineStart + lineDur + 0.05) return false;
    if (w.start < prev - 0.001) return false;
    prev = w.start;
  }
  return true;
}

/** 网易云 YRC。返回 {lines, wordLines}；无逐字行时 wordLines=0。 */
export function parseYrc(text) {
  const lines = [];
  let wordLines = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('{')) {
      try {
        const j = JSON.parse(line);
        const t = (Number(j.t) || 0) / 1000;
        const txt = (j.c || []).map((c) => c.tx || '').join('').trim();
        if (txt) lines.push({ time: t, text: txt });
      } catch { /* 非法 JSON 行丢弃 */ }
      continue;
    }
    const head = line.match(/^\[(\d+),(\d+)\](.*)$/);
    if (!head) continue;
    const start = Number(head[1]) / 1000;
    const dur = Number(head[2]) / 1000;
    const words = [];
    let plain = '';
    const re = /\((\d+),(\d+),\d+\)([^(]*)/g;
    let m;
    while ((m = re.exec(head[3])) !== null) {
      const wtext = m[3];
      plain += wtext;
      if (wtext) {
        words.push({ start: Number(m[1]) / 1000, dur: Number(m[2]) / 1000, text: wtext });
      }
    }
    const txt = plain.trim();
    if (!txt) continue;
    if (words.length >= 2 && validWords(words, start, dur)) {
      lines.push({ time: start, text: txt, words });
      wordLines++;
    } else {
      lines.push({ time: start, text: txt });
    }
  }
  lines.sort((a, b) => a.time - b.time);
  return { lines, wordLines };
}

/** 波点/酷我 lrcx 原文（含 <a,b> 标记）。返回 {lines, wordLines}。 */
export function parseKuwoWord(text) {
  const lines = [];
  let wordLines = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const head = raw.match(/^\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\](.*)$/);
    if (!head) continue;
    const start = Number(head[1]) * 60 + Number(head[2]) +
      (head[3] ? Number(head[3].padEnd(3, '0')) / 1000 : 0);
    const words = [];
    let plain = '';
    const re = /<(-?\d+),(-?\d+)>([^<]*)/g;
    let m;
    while ((m = re.exec(head[4])) !== null) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const wtext = m[3];
      plain += wtext;
      if (wtext) {
        words.push({
          start: start + (a + b) / 16000,
          dur: Math.max(0, (a - b) / 16000),
          text: wtext,
        });
      }
    }
    const txt = plain.trim();
    if (!txt) continue;
    // 行时长未知（下一行起点在排序后才知道），先只校验单调/非负/不早于行首
    if (words.length >= 2 && validWords(words, start, 0)) {
      lines.push({ time: start, text: txt, words });
      wordLines++;
    } else {
      lines.push({ time: start, text: txt });
    }
  }
  lines.sort((a, b) => a.time - b.time);
  // 二次校验：字末不得越过下一行起点太多（越界行降级行级）
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.words) continue;
    const next = lines[i + 1]?.time;
    if (next && l.words.some((w) => w.start + w.dur > next + 0.5)) {
      delete l.words;
      wordLines--;
    }
  }
  return { lines, wordLines };
}

/** 自动探测格式解析逐字文本；识别不了返回 {lines:[],wordLines:0}。 */
export function parseWordLyric(text) {
  const s = String(text || '');
  if (!s.trim()) return { lines: [], wordLines: 0 };
  if (/^\[\d+,\d+\]\(/m.test(s)) return parseYrc(s);
  if (/<-?\d+,-?\d+>/.test(s)) return parseKuwoWord(s);
  return { lines: [], wordLines: 0 };
}

/**
 * 版本不匹配判定：逐字末行结束与曲目时长偏差过大 → 不用逐字（降级行级）。
 * durationSec 未知（0）时不判定。阈值 20s（探针样本正常偏差 <10s）。
 */
export function wordLyricMatchesDuration(lines, durationSec, toleranceSec = 20) {
  if (!durationSec || !lines?.length) return true;
  const last = lines[lines.length - 1];
  const end = last.words?.length
    ? Math.max(...last.words.map((w) => w.start + w.dur))
    : last.time;
  return Math.abs(end - durationSec) <= toleranceSec || end < durationSec;
}
