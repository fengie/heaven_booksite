const windowMs = 5 * 60 * 1000;
const perHandleLimit = 10;
const totalLimit = 300;

// Bound local work even when no trusted ingress address is available. A
// programmatic caller cannot create unlimited buckets with arbitrary handles.
export function createSignInLimit({ now = Date.now } = {}) {
  let resetsAt = 0;
  let total = 0;
  const handles = new Map();
  return {
    attempt(handle) {
      const time = now();
      if (time >= resetsAt) {
        resetsAt = time + windowMs;
        total = 0;
        handles.clear();
      }
      const count = handles.get(handle) ?? 0;
      if (total >= totalLimit || count >= perHandleLimit)
        return Math.max(1, Math.ceil((resetsAt - time) / 1000));
      total++;
      handles.set(handle, count + 1);
      return 0;
    },
    accepted(handle) { handles.delete(handle); },
  };
}
