import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

type Verification = {
  certNumber: string;
  status: 'VALID' | 'REVOKED' | 'REPLACED' | 'NOT_FOUND';
  candidateNameMasked?: string;
  courseName?: string;
  replacedByCertNumber?: string;
};

function VerifyCertificate({ certNumber }: { certNumber: string }) {
  const [result, setResult] = useState<Verification>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const api = new URL(window.location.origin);
    api.port = '4003';
    api.pathname = '/api/v1/verify/' + encodeURIComponent(certNumber);
    void fetch(api, { signal: controller.signal }).then(async response => {
      if (!response.ok && response.status !== 404) throw new Error('Verification failed');
      setResult(await response.json() as Verification);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [certNumber]);
  return (
    <>
      <h2>Verify certificate</h2>
      <p>{certNumber}</p>
      <p role="status">{error ? 'Verification is unavailable.' : result?.status ?? 'Checking certificate…'}</p>
      {result?.candidateNameMasked && <p>{result.candidateNameMasked}</p>}
      {result?.courseName && <p>{result.courseName}</p>}
      {result?.replacedByCertNumber && (
        <a href={'/verify/' + encodeURIComponent(result.replacedByCertNumber)}>View replacement certificate</a>
      )}
    </>
  );
}

const certificate = /^\/verify\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/?$/.exec(window.location.pathname)?.[1];
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <main>
      <h1>SkillPass</h1>
      {certificate
        ? <VerifyCertificate certNumber={certificate} />
        : <p>Certificate Issuance and Verification Platform</p>}
    </main>
  </StrictMode>,
);
