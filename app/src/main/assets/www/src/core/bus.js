/**
 * 极简事件总线。用于播放器状态、库数据变更的跨模块广播。
 */
const listeners = new Map();

/**
 * @param {string} event
 * @param {(payload:any)=>void} handler
 * @returns {() => void} 取消订阅
 */
export function on(event, handler) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(handler);
  return () => listeners.get(event)?.delete(handler);
}

/**
 * @param {string} event
 * @param {any} [payload]
 */
export function emit(event, payload) {
  const set = listeners.get(event);
  if (!set) return;
  for (const handler of [...set]) {
    try {
      handler(payload);
    } catch (err) {
      // 单个订阅者异常不应中断其它订阅者
      console.error(`[bus] handler error on "${event}"`, err);
    }
  }
}

/** 仅保留最后一次调用的延迟执行 */
export function debounce(fn, wait = 300) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}
