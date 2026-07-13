import { useEffect, useRef, useState } from 'react';
import { runSnapshot, getSnapshotStatus } from '../lib/api.js';

const ACTIVE = 'running';

export default function SnapshotButton() {
  const [status, setStatus] = useState(null);
  const [showModal, setShowModal] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const pollRef = useRef(null);

  const isRunning = status?.status === ACTIVE;

  async function refresh() {
    try { setStatus(await getSnapshotStatus()); } catch { /* ignore */ }
  }

  useEffect(() => { refresh(); }, []);

  useEffect(() => {
    if (isRunning && !pollRef.current) {
      pollRef.current = setInterval(refresh, 5000);
    } else if (!isRunning && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };
  }, [isRunning]);

  async function submit(e) {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const { status: code, body } = await runSnapshot(password);
      if (code === 202) {
        setShowModal(false);
        setPassword('');
        refresh();
      } else if (code === 401) setError('Невірний пароль');
      else if (code === 409) { setError('Прогін уже виконується'); refresh(); }
      else if (code === 429) setError('Забагато спроб, зачекай хвилину');
      else if (code === 503) setError('Функція вимкнена на сервері');
      else setError(body?.error || 'Помилка запуску');
    } catch {
      setError('Помилка мережі, спробуй ще');
    } finally {
      setSubmitting(false);
    }
  }

  const label = status?.finished_at
    ? `Оновлено: ${new Date(status.finished_at).toLocaleString()}`
    : status?.started_at ? `Запущено: ${new Date(status.started_at).toLocaleString()}` : '';

  return (
    <div className="flex items-center justify-between gap-3 flex-wrap">
      <div className="text-xs text-slate-400 dark:text-slate-500">{label}</div>
      <div className="flex items-center gap-3">
        {isRunning && (
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {(status.processed ?? 0).toLocaleString()} / {(status.total ?? 0).toLocaleString()}
          </span>
        )}
        <button
          onClick={() => { setError(''); setShowModal(true); }}
          disabled={isRunning}
          className="px-3 py-1.5 text-sm rounded-md font-medium bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {isRunning ? 'Збираю снапшот…' : 'Зібрати новий снапшот'}
        </button>
      </div>

      {showModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setShowModal(false)}>
          <form
            onSubmit={submit}
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 w-full max-w-sm shadow-lg space-y-3"
          >
            <div className="text-sm font-semibold text-slate-800 dark:text-slate-200">Запустити новий снапшот</div>
            <input
              type="password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Пароль"
              className="w-full px-3 py-2 text-sm rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
            />
            {error && <div className="text-xs text-red-500">{error}</div>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowModal(false)} className="px-3 py-1.5 text-sm rounded-md text-slate-500 hover:text-slate-700 dark:hover:text-slate-300">
                Скасувати
              </button>
              <button type="submit" disabled={submitting || !password} className="px-3 py-1.5 text-sm rounded-md font-medium bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-50">
                {submitting ? '…' : 'Запустити'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
