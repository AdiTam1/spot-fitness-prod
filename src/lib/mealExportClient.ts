/**
 * Browser-side orchestration of an export: one request per trainee per <=31-day chunk, sequential
 * (never parallel bursts), merged into a single object. Keeps every response small and bounded.
 */
import {
  EXPORT_MAX_DAYS_PER_REQUEST,
  mergeExportChunks,
  splitRangeIntoChunks,
  type MealExportChunk,
} from '@/lib/mealExport';

export interface ExportFetchParams {
  endpoint: '/api/export/trainee-meals' | '/api/admin/meals-export';
  traineeId: string;
  from: string;
  to: string;
  anonymize: boolean;
  trace?: boolean;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export class ExportFetchError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function fetchTraineeExport(p: ExportFetchParams): Promise<MealExportChunk> {
  const chunks = splitRangeIntoChunks(p.from, p.to, EXPORT_MAX_DAYS_PER_REQUEST);
  const results: MealExportChunk[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const q = new URLSearchParams({
      traineeId: p.traineeId,
      from: chunks[i].from,
      to: chunks[i].to,
      anonymize: p.anonymize ? '1' : '0',
      first: i === 0 ? '1' : '0',
    });
    if (p.trace) q.set('trace', '1');
    const res = await fetch(`${p.endpoint}?${q.toString()}`, {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: p.signal,
    });
    if (!res.ok) {
      let msg = 'הייצוא נכשל';
      try {
        const j = (await res.json()) as { error?: string };
        if (j?.error) msg = j.error;
      } catch {
        // keep generic message
      }
      throw new ExportFetchError(msg, res.status);
    }
    results.push((await res.json()) as MealExportChunk);
    p.onProgress?.(i + 1, chunks.length);
  }
  return mergeExportChunks(results);
}

export function downloadTextFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
