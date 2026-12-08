import { useCallback, useEffect, useRef, useState } from "react";
import type {
  WorkflowRunNodeResult,
  WorkflowRunWorkspaceNode,
  WorkflowRunWorkspaceResult,
} from "@plexus/protocol";

export type LoadWorkflowWorkspaceFn = (runId: string) => Promise<WorkflowRunWorkspaceResult>;
export type LoadWorkflowNodeResultFn = (
  runId: string,
  siteId: string,
  ordinal: number,
) => Promise<WorkflowRunNodeResult>;

const REFRESH_DEBOUNCE_MS = 250;
const nodeResultCache = new Map<string, WorkflowRunNodeResult>();

export function resetWorkspaceResultCache(): void {
  nodeResultCache.clear();
}

export interface WorkflowRunWorkspaceState {
  nodes: readonly WorkflowRunWorkspaceNode[];
  loaded: boolean;
  loading: boolean;
  truncated: boolean;
  unavailable: boolean;
  error: string | null;
}

export function useWorkflowRunWorkspace(options: {
  runId: string;
  refreshSignal?: number;
  enabled?: boolean;
  loader?: LoadWorkflowWorkspaceFn;
}): WorkflowRunWorkspaceState {
  const { runId, loader, refreshSignal } = options;
  const enabled = options.enabled !== false && runId.length > 0;
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const hasLoader = loader !== undefined;

  const [nodes, setNodes] = useState<readonly WorkflowRunWorkspaceNode[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestVersionRef = useRef(0);

  const fetchNodes = useCallback(async () => {
    const currentLoader = loaderRef.current;
    if (!hasLoader || !currentLoader) {
      setUnavailable(true);
      setLoaded(true);
      setLoading(false);
      return;
    }
    const reqVersion = ++requestVersionRef.current;
    setLoading(true);
    try {
      const res = await currentLoader(runId);
      if (reqVersion !== requestVersionRef.current) return;
      setNodes(res.nodes);
      setTruncated(res.truncated === true);
      setUnavailable(false);
      setError(null);
      setLoaded(true);
      setLoading(false);
    } catch (err) {
      if (reqVersion !== requestVersionRef.current) return;
      setLoading(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [hasLoader, runId]);

  useEffect(() => {
    requestVersionRef.current += 1;
    setNodes([]);
    setLoaded(false);
    setTruncated(false);
    setUnavailable(false);
    setError(null);
    if (!enabled) {
      setLoading(false);
      return;
    }
    void fetchNodes();
  }, [enabled, fetchNodes]);

  const lastSignalRef = useRef<number | undefined>(refreshSignal);
  useEffect(() => {
    if (!enabled || !hasLoader || refreshSignal === undefined) return;
    if (lastSignalRef.current === refreshSignal) return;
    lastSignalRef.current = refreshSignal;
    const timer = window.setTimeout(() => {
      void fetchNodes();
    }, REFRESH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [enabled, fetchNodes, hasLoader, refreshSignal]);

  return { nodes, loaded, loading, truncated, unavailable, error };
}

export function useWorkflowRunNodeResult(options: {
  runId: string;
  siteId: string;
  ordinal: number;
  enabled: boolean;
  loader?: LoadWorkflowNodeResultFn;
}): {
  result: WorkflowRunNodeResult | undefined;
  loading: boolean;
  error: string | null;
} {
  const { runId, siteId, ordinal, enabled, loader } = options;
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const hasLoader = loader !== undefined;
  const cacheKey = `${runId}:${siteId}@${ordinal}`;
  const cached = nodeResultCache.get(cacheKey);
  const [result, setResult] = useState<WorkflowRunNodeResult | undefined>(cached);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const existing = nodeResultCache.get(cacheKey);
    if (existing) {
      setResult(existing);
      setLoading(false);
      setError(null);
      return;
    }
    const currentLoader = loaderRef.current;
    if (!enabled || !hasLoader || !currentLoader) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void currentLoader(runId, siteId, ordinal)
      .then((fetched) => {
        if (cancelled) return;
        if (fetched.status === "completed") {
          nodeResultCache.set(cacheKey, fetched);
        }
        setResult(fetched);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, enabled, hasLoader, ordinal, runId, siteId]);

  return { result, loading, error };
}
