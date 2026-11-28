import { useEffect, useState } from 'react';
import { messageFor, request } from './api';
import { Status } from './components';
import { localDate, type Verification } from './models';

export function PublicVerify({ certNumber }: { certNumber: string }) {
  const [number, setNumber] = useState(certNumber);
  const [result, setResult] = useState<Verification>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!certNumber) return;
    const controller = new AbortController();
    void request('verification', '/v1/verify/' + encodeURIComponent(certNumber), { signal: controller.signal })
      .then(async response => {
        if (!response.ok && response.status !== 404) throw new Error('Verification is unavailable.');
        const payload = await response.json() as Verification;
        if (!controller.signal.aborted) setResult(payload);
      }).catch(error => { if (!controller.signal.aborted) setError(messageFor(error)); });
    return () => controller.abort();
  }, [certNumber]);

  return <section className="public-page">
    <h1>Verify a certificate</h1>
    <form className="panel" onSubmit={event => {
      event.preventDefault();
      if (number.trim()) window.location.assign('/verify/' + encodeURIComponent(number.trim()));
    }}>
      <label htmlFor="verification-number">Certificate number</label>
      <div className="inline">
        <input id="verification-number" required maxLength={128} value={number} onChange={event => setNumber(event.target.value)} />
        <button type="submit">Verify</button>
      </div>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
    {!error && !result && certNumber && <p role="status">Checking certificate…</p>}
    {result && <section className="panel" aria-label="Verification result">
      <h2><Status value={result.status} /></h2>
      <dl className="details">
        <dt>Certificate</dt><dd>{result.certNumber}</dd>
        {result.candidateNameMasked && <><dt>Candidate</dt><dd>{result.candidateNameMasked}</dd></>}
        {result.courseName && <><dt>Course</dt><dd>{result.courseName}</dd></>}
        {result.ruleVersion != null && <><dt>Course rule version</dt><dd>v{result.ruleVersion}</dd></>}
        {result.issuedAt && <><dt>Issued</dt><dd>{localDate(result.issuedAt)}</dd></>}
        {result.revokedAt && <><dt>Revoked</dt><dd>{localDate(result.revokedAt)}</dd></>}
      </dl>
      {result.replacedByCertNumber && <a href={'/verify/' + encodeURIComponent(result.replacedByCertNumber)}>View replacement certificate</a>}
    </section>}
  </section>;
}
