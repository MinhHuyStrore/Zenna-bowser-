import { useCallback, useEffect, useState } from 'react';
import type { AiAdminInfo, ModelView } from '../../../shared/types';

type BenchStatus = { running: boolean; done: number; total: number; phase: string };
type BenchResults = { runs: Record<string, { finished_at: number; summary: Record<string, { composite: number | null; avg_latency_ms: number | null; failures: number }> }> };
type BackendStatus = { running: boolean; owned: boolean; error: string; url: string };
type EngineStatus = {
  active?: { engine: string; label?: string };
  requested?: string;
  fallbackNotice?: string | null;
  error?: string;
};

const STATUS_COLORS: Record<string, string> = {
  HEALTHY: '#34c07a',
  DEGRADED: '#e8b93c',
  UNAVAILABLE: '#f97066',
  DISABLED: '#777e8c',
  UNVERIFIED: '#8a7cff',
};

/**
 * VIEW: AI model management (Phase 9). Talks ONLY through the window.zena
 * bridge (main-process controller); it never fetches the backend itself and
 * can never see the API key (main is the caller).
 */
export default function AiModelsPanel() {
  const [info, setInfo] = useState<AiAdminInfo | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, string>>({});
  const [bench, setBench] = useState<BenchStatus | null>(null);
  const [benchRes, setBenchRes] = useState<BenchResults | null>(null);
  const [beStatus, setBeStatus] = useState<BackendStatus | null>(null);
  const [engine, setEngine] = useState<EngineStatus | null>(null);

  const refreshEngine = useCallback(async () => {
    setEngine((await window.zena?.browserStatus()) as EngineStatus ?? null);
  }, []);

  const refreshBackend = useCallback(async () => {
    setBeStatus((await window.zena?.backendStatus()) ?? null);
  }, []);

  const refresh = useCallback(async () => {
    const data = (await window.zena?.getAiModels()) as AiAdminInfo | null;
    if (data) {
      setInfo(data);
      setLoadErr(false);
    } else {
      setLoadErr(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    void refreshBackend();
    void refreshEngine();
    void (async () => {
      const r = (await window.zena?.aiBenchmarkResults()) as BenchResults | null;
      if (r) setBenchRes(r);
    })();
  }, [refresh, refreshBackend, refreshEngine]);

  // Poll benchmark progress while running (local admin endpoint, cheap).
  useEffect(() => {
    if (!bench?.running) return;
    const t = setInterval(async () => {
      const s = (await window.zena?.aiBenchmarkStatus()) as BenchStatus | null;
      setBench(s);
      if (s && !s.running) {
        clearInterval(t);
        const r = (await window.zena?.aiBenchmarkResults()) as BenchResults | null;
        if (r) setBenchRes(r);
      }
    }, 2000);
    return () => clearInterval(t);
  }, [bench?.running]);

  if (loadErr) {
    return (
      <p className="hint">
        Không load được model registry — kiểm tra backend đang chạy và Settings → AI backend URL.
      </p>
    );
  }
  if (!info) return <p className="hint">Đang tải model registry…</p>;

  const onToggle = async (m: ModelView, enabled: boolean) => {
    setBusy(`toggle:${m.model_id}`);
    await window.zena?.patchAiModel(m.model_id, { enabled });
    await refresh();
    setBusy(null);
  };

  const onPin = async (m: ModelView) => {
    setBusy(`pin:${m.model_id}`);
    await window.zena?.patchAiModel(m.model_id, { pinned: m.model_id !== info.router.default_model });
    await refresh();
    setBusy(null);
  };

  const onTest = async (m: ModelView) => {
    setBusy(`test:${m.model_id}`);
    setTestResults((t) => ({ ...t, [m.model_id]: 'đang gọi…' }));
    const r = (await window.zena?.testAiModel(m.model_id)) as
      | { ok: boolean; latency_ms?: number; error?: string; category?: string }
      | null;
    setTestResults((t) => ({
      ...t,
      [m.model_id]: r ? (r.ok ? `OK · ${(r.latency_ms ?? 0) / 1000}s` : `LỖI: ${r.error ?? r.category}`) : 'backend unreachable',
    }));
    await refresh();
    setBusy(null);
  };

  const onRouting = async (patch: Record<string, unknown>) => {
    setBusy('routing');
    await window.zena?.putAiRouting(patch);
    await refresh();
    setBusy(null);
  };

  const runBench = async (task?: string) => {
    setBusy('bench');
    const r = (await window.zena?.runAiBenchmark(task)) as { started?: boolean } | null;
    if (r?.started) setBench({ running: true, done: 0, total: 0, phase: task ?? 'all' });
    setBusy(null);
  };

  const lastRun = benchRes ? Object.entries(benchRes.runs).pop() : undefined;

  return (
    <div className="ai-models">
      <div className="ai-routing">
        <label className="switch">
          <input
            type="checkbox"
            checked={info.router.enabled}
            onChange={(e) => void onRouting({ enabled: e.target.checked })}
          />
          Intelligent Multi-Model Routing
        </label>
        <label className="switch">
          <input
            type="checkbox"
            checked={info.router.auto_fallback}
            onChange={(e) => void onRouting({ auto_fallback: e.target.checked })}
          />
          Auto fallback (tối đa {info.router.max_fallbacks})
        </label>
        <label className="switch">
          <input
            type="checkbox"
            checked={info.router.quality_priority}
            onChange={(e) => void onRouting({ quality_priority: e.target.checked })}
          />
          Quality priority (xếp theo benchmark)
        </label>
        <div className="ai-field">
          Default model
          <select
            value={info.router.default_model}
            onChange={(e) => void onRouting({ default_model: e.target.value })}
          >
            {info.models
              .filter((m) => m.verified && m.enabled)
              .map((m) => (
                <option key={m.model_id} value={m.model_id}>
                  {m.model_id}
                </option>
              ))}
          </select>
        </div>
        <div className="ai-actions">
          <button
            className="btn btn--primary"
            disabled={busy === 'bench' || !!bench?.running}
            onClick={() => void runBench()}
          >
            {bench?.running ? `Benchmark ${bench.done}/${bench.total}…` : 'Benchmark models'}
          </button>
          <button className="btn btn--ghost" onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
        {!info.key_configured && (
          <p className="hint">⚠ Chưa cấu hình ZENA_AI_API_KEY trong backend/.env — backend đang ở chế độ local.</p>
        )}
        <div className="be-row">
          <span>
            Trình duyệt:{' '}
            <select
              value={engine?.active?.engine === 'coccoc' ? 'coccoc' : 'zena'}
              disabled={busy === 'engine'}
              onChange={async (ev) => {
                const v = ev.target.value as 'zena' | 'coccoc';
                setBusy('engine');
                await window.zena?.setBrowserEngine(v);
                await refreshEngine();
                setBusy(null);
              }}
            >
              <option value="zena">Zena (tích hợp)</option>
              <option value="coccoc">Cốc Cốc (trình duyệt ngoài)</option>
            </select>
          </span>
          {engine?.fallbackNotice && (
            <em className="ev" title={engine.fallbackNotice}>
              Cốc Cốc không khả dụng → đang dùng Zena
            </em>
          )}
          {engine?.error && !engine?.active && <em className="ev">{engine.error}</em>}
        </div>
        <div className="be-row">
          <span>
            Embedded backend:{' '}
            <span className={'dot ' + (beStatus?.running ? 'dot--ok' : 'dot--bad')} />
            {beStatus?.running ? 'online' : 'offline'}
            {beStatus?.owned ? ' (managed)' : ''}
          </span>
          {beStatus && !beStatus.running && beStatus.error && <em className="ev">{beStatus.error}</em>}
          <button
            className="mini"
            disabled={busy === 'backend'}
            onClick={async () => {
              setBusy('backend');
              await window.zena?.retryBackend();
              await refreshBackend();
              await refresh();
              setBusy(null);
            }}
          >
            Reconnect
          </button>
        </div>
      </div>

      <table className="model-table">
        <thead>
          <tr>
            <th>Model</th>
            <th>Health</th>
            <th>Latency TB</th>
            <th>Capabilities</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {info.models.map((m) => (
            <tr key={m.model_id} className={m.enabled ? '' : 'row-off'}>
              <td>
                <strong>{m.model_id}</strong>
                {m.model_id === info.router.default_model && <span className="pin-chip">default</span>}
                {m.verified ? (
                  <div className="ev" title={m.verified_evidence}>verified ✓</div>
                ) : (
                  <div className="ev ev--warn" title={m.verified_evidence}>unverified</div>
                )}
                {testResults[m.model_id] && <div className="ev">{testResults[m.model_id]}</div>}
              </td>
              <td>
                <span className="dot" style={{ background: STATUS_COLORS[m.health.status] }} />
                {m.health.status}
                {m.health.success_rate !== null && (
                  <div className="ev">{Math.round(m.health.success_rate * 100)}% · {m.health.samples} mẫu</div>
                )}
              </td>
              <td>{m.health.avg_latency_ms ? `${(m.health.avg_latency_ms / 1000).toFixed(1)}s` : '—'}</td>
              <td className="caps">{(m.task_capabilities || []).slice(0, 4).join(', ')}</td>
              <td className="row-actions">
                <button
                  className="mini"
                  disabled={!!busy}
                  onClick={() => void onToggle(m, !m.enabled)}
                  title={m.enabled ? 'Khóa model (loại khỏi routing)' : 'Mở lại model'}
                >
                  {m.enabled ? 'Khóa' : 'Bật'}
                </button>
                <button
                  className="mini"
                  disabled={!!busy || !m.verified}
                  onClick={() => void onPin(m)}
                  title="Đặt làm default model"
                >
                  ★
                </button>
                <button
                  className="mini"
                  disabled={!!busy}
                  onClick={() => void onTest(m)}
                  title="Gọi thật model này 1 câu ngắn"
                >
                  Test
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <details className="bench-results">
        <summary>Kết quả benchmark gần nhất {lastRun ? `(${lastRun[0]})` : ''}</summary>
        {!lastRun && <p className="hint">Chưa có dữ liệu benchmark thật — bấm “Benchmark models”.</p>}
        {lastRun && (
          <table className="model-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Composite 0–1</th>
                <th>TB latency</th>
                <th>Lỗi</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(lastRun[1].summary || {}).map(([mid, s]) => (
                <tr key={mid}>
                  <td>{mid}</td>
                  <td>{s.composite !== null ? s.composite.toFixed(2) : '—'}</td>
                  <td>{s.avg_latency_ms ? `${(s.avg_latency_ms / 1000).toFixed(1)}s` : '—'}</td>
                  <td>{s.failures}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </details>
    </div>
  );
}
