import { useState } from 'react';
import { json, RequestError, request, useResource } from './api';
import { Feedback, LoadMessage, Status, Table, useAction } from './components';
import { localDate, type Certificate, type Correction, type ScreenProps } from './models';

function CertificateTable({ certificates, onChoose, onDownload }: {
  certificates: Certificate[]; onChoose?: (number: string) => void; onDownload?: (number: string) => void;
}) {
  if (!certificates.length) return <p>No certificates yet.</p>;
  return <Table columns={['Certificate', 'Candidate', 'Course', 'Status', 'Issued', 'Actions']}>
    {certificates.map(cert => <tr key={cert.certNumber}>
      <td><a href={'/verify/' + encodeURIComponent(cert.certNumber)}>{cert.certNumber}</a></td>
      <td>{cert.candidateName}</td><td>{cert.courseName}<small>Rule v{cert.ruleVersion}</small></td>
      <td><Status value={cert.status} />
        {cert.replacedByCertNumber && <small><a href={'/verify/' + encodeURIComponent(cert.replacedByCertNumber)}>View replacement</a></small>}
      </td>
      <td>{localDate(cert.issuedAt)}</td>
      <td>
        {onDownload && <button type="button" className="secondary compact" onClick={() => onDownload(cert.certNumber)}>Download PDF</button>}
        {onChoose && cert.status === 'active' && <button type="button" className="secondary compact" onClick={() => onChoose(cert.certNumber)}>Select</button>}
      </td>
    </tr>)}
  </Table>;
}

async function download(token: string, certNumber: string) {
  const response = await request('issuance', '/certificates/' + encodeURIComponent(certNumber) + '/download', { token });
  if (!response.ok) throw new RequestError(response.status, await response.json().catch(() => undefined));
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = certNumber + '.pdf';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function CandidateScreen({ session, revision, refresh }: ScreenProps) {
  const { token } = session;
  const certificates = useResource<Certificate[]>('issuance', '/certificates?limit=100', token, revision);
  const corrections = useResource<Correction[]>('workflow', '/corrections?limit=100', token, revision);
  const [selected, select] = useState('');
  const files = useAction();
  const action = useAction(refresh);
  const active = certificates.data?.filter(item => item.status === 'active') ?? [];
  return <>
    <section className="panel">
      <h2>My certificates</h2>
      <LoadMessage {...certificates} />
      <Feedback action={files} />
      {certificates.data && <CertificateTable certificates={certificates.data}
        onDownload={number => { void files.run(() => download(token, number)); }} />}
    </section>
    <form className="panel form" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      const result = await action.run(() => json('workflow', '/corrections', { token, method: 'POST',
        data: { certNumber: selected, correctedName: String(data.get('correctedName')).trim(), reason: String(data.get('reason')).trim() },
      }), 'Name correction requested.');
      if (result) { form.reset(); select(''); }
    }}>
      <h2>Request a name correction</h2>
      <label>Certificate
        <select value={selected} required onChange={event => select(event.target.value)}>
          <option value="" disabled>Select an active certificate</option>
          {active.map(cert => <option value={cert.certNumber} key={cert.certNumber}>{cert.courseName} · {cert.certNumber}</option>)}
        </select>
      </label>
      <label>Corrected name<input name="correctedName" required maxLength={160} /></label>
      <label>Reason<textarea name="reason" required maxLength={1500} /></label>
      <div><button disabled={!active.length || action.pending}>Request correction</button></div>
      <Feedback action={action} />
    </form>
    <section className="panel">
      <h2>My correction requests</h2>
      <LoadMessage {...corrections} />
      {corrections.data?.length ? <Table columns={['Certificate', 'Corrected name', 'Status', 'Decision reason']}>
        {corrections.data.map(item => <tr key={item.id}><td>{item.certNumber}</td><td>{item.correctedName}</td>
          <td><Status value={item.status} /></td><td>{item.decisionReason ?? '—'}</td></tr>)}
      </Table> : corrections.data && <p>No correction requests yet.</p>}
    </section>
  </>;
}

export function StateCertificates({ session, revision, refresh }: ScreenProps) {
  const { token } = session;
  const certificates = useResource<Certificate[]>('issuance', '/certificates?limit=100', token, revision);
  const [number, setNumber] = useState('');
  const action = useAction(refresh);
  return <>
    <form className="panel form" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const reason = String(new FormData(form).get('reason')).trim();
      if (!reason) { action.setError('Enter a reason for revocation.'); return; }
      const result = await action.run(() => json('workflow', '/certificates/' + encodeURIComponent(number.trim()) + '/revoke',
        { token, method: 'POST', data: { reason } }), 'Revocation requested.');
      if (result) { form.reset(); setNumber(''); }
    }}>
      <h2>Revoke a certificate</h2>
      <label>Certificate number<input value={number} onChange={event => setNumber(event.target.value)} required maxLength={128} /></label>
      <label>Reason<textarea name="reason" required maxLength={1500} /></label>
      <div><button className="danger" disabled={action.pending}>Revoke certificate</button></div>
      <Feedback action={action} />
    </form>
    <section className="panel">
      <h2>Certificates</h2>
      <LoadMessage {...certificates} />
      {certificates.data && <CertificateTable certificates={certificates.data} onChoose={setNumber} />}
    </section>
  </>;
}

function CorrectionDecision({ item, token, refresh }: { item: Correction; token: string; refresh: () => void }) {
  const action = useAction(refresh);
  return <form className="form compact-form" onSubmit={async event => {
    event.preventDefault();
    const decision = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') ?? 'approve';
    const reason = String(new FormData(event.currentTarget).get('reason')).trim();
    if (decision === 'reject' && !reason) { action.setError('Enter a reason to reject the correction.'); return; }
    await action.run(() => json('workflow', '/corrections/' + item.id + '/decision', { token, method: 'POST',
      data: { decision, ...(reason ? { reason } : {}) } }), 'Correction decision recorded.');
  }}>
    <label>Decision reason<input name="reason" maxLength={1500} placeholder="Required to reject" /></label>
    <div className="inline">
      <button className="compact" value="approve" disabled={action.pending}>Approve</button>
      <button className="compact secondary danger" value="reject" disabled={action.pending}>Reject</button>
    </div>
    <Feedback action={action} />
  </form>;
}

export function StateCorrections({ session, revision, refresh }: ScreenProps) {
  const corrections = useResource<Correction[]>('workflow', '/corrections?limit=100', session.token, revision);
  return <section className="panel">
    <h2>Name corrections</h2>
    <LoadMessage {...corrections} />
    {corrections.data?.length ? <Table columns={['Certificate', 'Corrected name', 'Request reason', 'Status', 'Decision']}>
      {corrections.data.map(item => <tr key={item.id}>
        <td><a href={'/verify/' + encodeURIComponent(item.certNumber)}>{item.certNumber}</a></td>
        <td>{item.correctedName}</td><td>{item.reason}</td><td><Status value={item.status} /></td>
        <td>{item.status === 'pending' ? <CorrectionDecision item={item} token={session.token} refresh={refresh} /> : item.decisionReason ?? '—'}</td>
      </tr>)}
    </Table> : corrections.data && <p>No correction requests yet.</p>}
  </section>;
}
