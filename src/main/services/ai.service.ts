// ---------------------------------------------------------------------------
// AIService — the only place that talks to the FastAPI AI backend
// (chat + model-management proxy for the Settings UI).
// Owns: payload shaping (camelCase contract), timeout, error normalization,
// routing-metadata mapping. Views never call fetch; controllers do.
// The API key lives ONLY on the backend; this service can never leak it.
// ---------------------------------------------------------------------------

import {
  LIMITS,
  sanitizeWebSelection,
  type AiRequest,
  type AiResponse,
} from '../../shared/types';
import { BackendService } from './backend.service';
import { SettingsService } from './settings.service';

// Backend (ZENA_AI_TIMEOUT, default 60s per model attempt + up to 2 fallbacks)
// is the layer of record; slack so its structured error reaches the overlay.
const REQUEST_TIMEOUT_MS = 240_000;
const ADMIN_TIMEOUT_MS = 8_000;
const BENCHMARK_TIMEOUT_MS = 20_000;

type RawRouting = {
  selected_model?: unknown;
  fallback_used?: unknown;
  selection_reason?: unknown;
  attempted?: unknown;
  skipped?: unknown;
};
type RawMetrics = {
  latency_ms?: unknown;
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  estimated_cost?: unknown;
};

function str(v: unknown, max = 300): string | undefined {
  return typeof v === 'string' ? v.slice(0, max) : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

class AiServiceImpl {
  private backendBase(): Promise<string> {
    return SettingsService.get().then((s) => s.backendUrl);
  }

  /**
   * Send a validated AI request. Never throws: transport failures come back
   * as { ok:false, source:'unavailable' } so the overlay can show an error.
   * If the embedded backend died, restart it once and retry transparently.
   */
  async ask(request: AiRequest): Promise<AiResponse> {
    const backendUrl = await this.backendBase();
    const first = await this.postAsk(backendUrl, request);
    if (first.source === 'unavailable' && !first.answer) {
      const revived = await BackendService.ensureForUrl(backendUrl);
      if (revived) return this.postAsk(backendUrl, request);
    }
    return first;
  }

  private async postAsk(backendUrl: string, request: AiRequest): Promise<AiResponse> {
    const selection = sanitizeWebSelection(request.selection);
    if (!selection) {
      return { ok: false, kind: 'normal', answer: '', error: 'Invalid selection payload', source: 'unavailable' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(`${backendUrl}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: request.intent, selection }),
        signal: controller.signal,
      });

      if (!res.ok) {
        return {
          ok: false, kind: 'normal', answer: '',
          error: `AI backend responded ${res.status}`, source: 'unavailable',
        };
      }

      const data = (await res.json()) as Record<string, unknown>;
      const answer = str(data.answer, LIMITS.answerMaxChars) ?? '';
      const routing = data.routing as RawRouting | undefined;
      const metrics = data.metrics as RawMetrics | undefined;
      const kindRaw = data.kind;
      return {
        ok: data.ok === true,
        kind:
          kindRaw === 'multiple-choice' || kindRaw === 'essay' || kindRaw === 'programming'
            ? kindRaw
            : 'normal',
        answer,
        error: str(data.error, 500),
        source: 'backend',
        taskType: str(data.task_type, 40),
        routing: routing
          ? {
              selectedModel: str(routing.selected_model, 80) ?? '',
              fallbackUsed: routing.fallback_used === true,
              selectionReason: str(routing.selection_reason, 400) ?? '',
              attempted: Array.isArray(routing.attempted) ? routing.attempted.map(String).slice(0, 6) : [],
              skipped: Array.isArray(routing.skipped)
                ? routing.skipped.slice(0, 6).map((s) => ({
                    model: String((s as Record<string, unknown>)?.model ?? ''),
                    reason: String((s as Record<string, unknown>)?.reason ?? '').slice(0, 120),
                  }))
                : [],
            }
          : undefined,
        metrics: metrics
          ? {
              latencyMs: num(metrics.latency_ms) ?? 0,
              promptTokens: num(metrics.prompt_tokens),
              completionTokens: num(metrics.completion_tokens),
              estimatedCost: num(metrics.estimated_cost),
            }
          : undefined,
      };
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false, kind: 'normal', answer: '',
        error: aborted ? 'AI request timed out' : 'AI backend is not reachable',
        source: 'unavailable',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---- Model-management proxy (Settings UI, Phase 9) ----------------------
  // Generic helper: admin endpoints answer JSON or null when unreachable.

  private async adminJson<T>(path: string, init?: RequestInit, timeoutMs = ADMIN_TIMEOUT_MS): Promise<T | null> {
    const backendUrl = await this.backendBase();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${backendUrl}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  getModels(): Promise<unknown | null> {
    return this.adminJson('/api/models');
  }

  setModelEnabled(modelId: string, enabled: boolean): Promise<unknown | null> {
    const id = encodeURIComponent(String(modelId).slice(0, 80));
    return this.adminJson(`/api/models/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }, 15_000);
  }

  pinModel(modelId: string, pinned: boolean): Promise<unknown | null> {
    const id = encodeURIComponent(String(modelId).slice(0, 80));
    return this.adminJson(`/api/models/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ pinned }),
    }, 15_000);
  }

  setRouting(patch: Record<string, unknown>): Promise<unknown | null> {
    return this.adminJson('/api/routing', { method: 'PUT', body: JSON.stringify(patch) }, 15_000);
  }

  testModel(modelId: string): Promise<unknown | null> {
    const id = encodeURIComponent(String(modelId).slice(0, 80));
    return this.adminJson(`/api/models/${id}/test`, { method: 'POST' }, 100_000);
  }

  runBenchmark(task?: string): Promise<unknown | null> {
    const q = typeof task === 'string' && task ? `?task=${encodeURIComponent(task.slice(0, 40))}` : '';
    return this.adminJson(`/api/benchmark/run${q}`, { method: 'POST' }, 15_000);
  }

  benchmarkStatus(): Promise<unknown | null> {
    return this.adminJson('/api/benchmark/status', { method: 'GET' }, 5_000);
  }

  benchmarkResults(): Promise<unknown | null> {
    return this.adminJson('/api/benchmark/results', { method: 'GET' }, BENCHMARK_TIMEOUT_MS);
  }
}

export const AIService = new AiServiceImpl();
