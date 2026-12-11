import { useCallback, useEffect, useState } from 'react';
import { tool } from './api.js';

/** Loads tool(name, args) and reloads on demand; args are compared by JSON. */
export function useTool(name, args = {}) {
  const key = JSON.stringify(args);
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    return tool(name, JSON.parse(key))
      .then((data) => setState({ data, error: null, loading: false }))
      .catch((e) => setState({ data: null, error: e.message, loading: false }));
  }, [name, key]);
  useEffect(() => {
    reload();
    window.addEventListener('ep-synced', reload);
    return () => window.removeEventListener('ep-synced', reload);
  }, [reload]);
  return { ...state, reload };
}

/** Runs an action, shows its error, and calls onDone. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const run = async (fn, onDone) => {
    setBusy(true); setError(null);
    try { const out = await fn(); onDone?.(out); return out; } catch (e) { setError(e.message); return null; } finally { setBusy(false); }
  };
  return { busy, error, run, setError };
}
