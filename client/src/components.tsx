import { useState, type ReactNode } from 'react';
import { messageFor, RequestError } from './api';

export function Status({ value }: { value: string }) {
  const tone = ['active', 'approved', 'valid'].includes(value.toLowerCase()) ? 'positive' :
    ['rejected', 'revoked', 'not_found'].includes(value.toLowerCase()) ? 'negative' : 'neutral';
  return <span className={'status ' + tone}>{value.replaceAll('_', ' ')}</span>;
}

export function LoadMessage({ loading, error }: { loading: boolean; error?: string }) {
  if (error) return <p role="alert" className="error">{error}</p>;
  return loading ? <p role="status">Loading…</p> : null;
}

export function useAction(refresh?: () => void) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string>();
  async function run<T>(task: () => Promise<T>, success?: string) {
    setError(undefined);
    setNotice('');
    setPending(true);
    try {
      const result = await task();
      if (success) setNotice(success);
      refresh?.();
      return result;
    } catch (problem) {
      setError(messageFor(problem));
      return undefined;
    } finally {
      setPending(false);
    }
  }
  return { pending, notice, error, setError, run };
}

export function Feedback({ action }: { action: Pick<ReturnType<typeof useAction>, 'notice' | 'error'> }) {
  return <>
    {action.error && <p className="error" role="alert">{action.error}</p>}
    {action.notice && <p className="notice" role="status">{action.notice}</p>}
  </>;
}

export function Table({ columns, children }: { columns: string[]; children: ReactNode }) {
  return <div className="table-scroll"><table>
    <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
    <tbody>{children}</tbody>
  </table></div>;
}

export type RowIssue = { row: number; field: string; reason: string };
export function uploadIssues(error: unknown): RowIssue[] {
  if (!(error instanceof RequestError) || !Array.isArray(error.details)) return [];
  return error.details as RowIssue[];
}
