import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchArtifactTextPreview } from '../api';
import { copyText } from '../utils/format';

export function useCopy() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copy = useCallback(async (key: string, value: string) => {
    if (await copyText(value)) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((p) => (p === key ? null : p)), 1500);
    }
  }, []);
  return { copiedKey, copy };
}

export function useArtifactPreview() {
  const [previews, setPreviews] = useState<Record<string, { loading: boolean; text?: string; err?: string }>>({});
  const openRef = useRef<Set<string>>(new Set());

  const togglePreview = useCallback(async (id: string) => {
    if (openRef.current.has(id)) {
      openRef.current.delete(id);
      setPreviews((curr) => {
        const next = { ...curr };
        delete next[id];
        return next;
      });
      return;
    }
    openRef.current.add(id);
    setPreviews((curr) => ({ ...curr, [id]: { loading: true } }));
    try {
      const text = await fetchArtifactTextPreview(id);
      if (!openRef.current.has(id)) return;
      setPreviews((curr) => ({ ...curr, [id]: { loading: false, text } }));
    } catch (err) {
      if (!openRef.current.has(id)) return;
      setPreviews((curr) => ({ ...curr, [id]: { loading: false, err: err instanceof Error ? err.message : 'Preview failed' } }));
    }
  }, []);
  return { previews, togglePreview };
}

export function useTick(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}
