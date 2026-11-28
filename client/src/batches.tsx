import { useEffect, useRef, useState } from 'react';
import { json, useResource } from './api';
import { Feedback, LoadMessage, Status, Table, uploadIssues, useAction, type RowIssue } from './components';
import { label, localDate, reviewStageFor, shortId, type Batch, type BatchCandidate, type BatchDetail,
  type Course, type Delegation, type Officer, type ScreenProps } from './models';

function RosterUpload({ token, courses, batchId, finished }: {
  token: string; courses?: Course[]; batchId?: string; finished: (id: string) => void;
}) {
  const action = useAction();
  const [issues, setIssues] = useState<RowIssue[]>([]);
  return <form className="panel form" onSubmit={async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setIssues([]);
    const result = await action.run(async () => {
      try {
        return await json<{ id: string }>('workflow', batchId ? '/batches/' + batchId + '/resubmit' : '/batches', {
          token, method: batchId ? 'PUT' : 'POST', data,
        });
      } catch (error) {
        const errors = uploadIssues(error);
        if (errors.length) {
          setIssues(errors);
          throw new Error('Fix the listed rows and upload the roster again.');
        }
        throw error;
      }
    }, batchId ? 'Batch resubmitted.' : 'Draft batch created.');
    if (result) { form.reset(); finished(result.id); }
  }}>
    <h2>{batchId ? 'Resubmit roster' : 'Upload roster'}</h2>
    {!batchId && <label>Course
      <select name="courseId" required defaultValue="">
        <option value="" disabled>Select a course</option>
        {courses?.map(course => <option key={course.id} value={course.id}>
          {course.code} · {course.name} (v{course.ruleVersions[0]?.version ?? '—'})
        </option>)}
      </select>
    </label>}
    <label>CSV file<input name="file" type="file" accept=".csv,text/csv" required /></label>
    <p className="muted">Columns: <code>candidateEmail,candidateName,attendance,marks,practicalMarks</code>. Practical marks may be blank.</p>
    <div><button disabled={action.pending || (!batchId && !courses?.length)}>{batchId ? 'Resubmit batch' : 'Create draft'}</button></div>
    <Feedback action={action} />
    {issues.length > 0 && <Table columns={['Row', 'Field', 'Reason']}>
      {issues.map((issue, index) => <tr key={index}><td>{issue.row === 0 ? 'Header' : issue.row}</td><td>{issue.field}</td><td>{issue.reason}</td></tr>)}
    </Table>}
  </form>;
}

function BatchTable({ batches, courses, selected, select }: {
  batches: Batch[]; courses?: Course[]; selected?: string; select: (id: string) => void;
}) {
  if (!batches.length) return <p>No batches in this list.</p>;
  return <Table columns={['Batch', 'Course', 'Candidates', 'Status', 'SLA deadline']}>
    {batches.map(batch => <tr key={batch.id} className={selected === batch.id ? 'selected' : undefined}>
      <td><button type="button" className="link" aria-pressed={selected === batch.id} onClick={() => select(batch.id)}>{shortId(batch.id)}</button></td>
      <td>{courses?.find(course => course.id === batch.courseId)?.name ?? shortId(batch.courseId)}</td>
      <td>{batch._count.candidates}</td><td><Status value={batch.status} /></td><td>{localDate(batch.slaDeadline)}</td>
    </tr>)}
  </Table>;
}

function BatchSummary({ batch, override }: { batch: BatchDetail; override?: (candidate: BatchCandidate) => void }) {
  return <>
    <h2>{batch.ruleVersion.course.name} · {shortId(batch.id)}</h2>
    <dl className="details">
      <dt>Status</dt><dd><Status value={batch.status} /></dd>
      <dt>Course rule version</dt><dd>v{batch.ruleVersion.version}</dd>
      <dt>Candidate count</dt><dd>{batch.candidates.length}</dd>
      <dt>SLA deadline</dt><dd>{localDate(batch.slaDeadline)}</dd>
    </dl>
    {batch.correctionRequests.map(item => <p key={item.id}><strong>{item.status === 'open' ? 'Return reason' : 'Previous return'}</strong> {item.reason}</p>)}
    <Table columns={['Candidate', 'Attendance', 'Marks', 'Practical', 'Evaluation']}>
      {batch.candidates.map(item => <tr key={item.id}>
        <td>{item.candidate.name}<small>{item.candidate.email}</small></td>
        <td>{item.attendance}</td><td>{item.marks}</td><td>{item.practicalMarks ?? '—'}</td>
        <td>
          {item.overrideFlag ? <><Status value="overridden" /><small>{item.overrideReason}</small></> :
            <Status value={item.qualified ? 'qualified' : 'not qualified'} />}
          {item.ruleEvaluationJson?.failures.map(failure => <small key={failure}>{label(failure)}</small>)}
          {override && !item.qualified && <button className="secondary compact" type="button" onClick={() => override(item)}>Record override</button>}
        </td>
      </tr>)}
    </Table>
  </>;
}

export function CentreScreen({ session, revision, refresh }: ScreenProps) {
  const { token } = session;
  const [selected, select] = useState<string>();
  const courses = useResource<Course[]>('workflow', '/courses?limit=100', token, revision);
  const batches = useResource<Batch[]>('workflow', '/batches?limit=100', token, revision);
  const detail = useResource<BatchDetail>('workflow', selected ? '/batches/' + selected : undefined, token, revision);
  const action = useAction(refresh);
  const finish = (id: string) => { select(id); refresh(); };

  return <>
    <LoadMessage {...courses} />
    <RosterUpload token={token} courses={courses.data} finished={finish} />
    <section className="panel">
      <h2>Batch status</h2>
      <LoadMessage {...batches} />
      {batches.data && <BatchTable batches={batches.data} courses={courses.data} selected={selected} select={select} />}
    </section>
    <LoadMessage {...detail} />
    {detail.data && <section className="panel">
      <BatchSummary batch={detail.data} />
      {detail.data.status === 'draft' && <div>
        <button type="button" disabled={action.pending} onClick={() => void action.run(() => json('workflow',
          '/batches/' + detail.data!.id + '/submit', { token, method: 'POST' }), 'Submitted to district review.')}>Submit batch</button>
        <Feedback action={action} />
      </div>}
    </section>}
    {detail.data?.status === 'returned' && <RosterUpload key={detail.data.id} token={token} batchId={detail.data.id} finished={finish} />}
  </>;
}

function OverrideDialog({ candidate, batch, token, onClose, refresh }: {
  candidate: BatchCandidate; batch: BatchDetail; token: string; onClose: () => void; refresh: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const action = useAction(refresh);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} onCancel={event => { event.preventDefault(); onClose(); }} aria-labelledby="override-title">
    <form className="form" onSubmit={async event => {
      event.preventDefault();
      const reason = String(new FormData(event.currentTarget).get('reason')).trim();
      if (!reason) { action.setError('Enter a reason for the override.'); return; }
      const result = await action.run(() => json('workflow', '/batches/' + batch.id + '/candidates/' + candidate.candidateId + '/override', {
        token, method: 'POST', data: { overrideReason: reason },
      }));
      if (result) onClose();
    }}>
      <h2 id="override-title">Override qualification</h2>
      <p>{candidate.candidate.name}</p>
      <label>Override reason<textarea name="reason" required maxLength={1500} autoFocus /></label>
      <Feedback action={action} />
      <div className="inline">
        <button disabled={action.pending}>Record override</button>
        <button type="button" className="secondary" onClick={onClose}>Cancel</button>
      </div>
    </form>
  </dialog>;
}

export function ReviewQueue({ session, revision, refresh }: ScreenProps) {
  const { token, user } = session;
  const [selected, select] = useState<string>();
  const [override, setOverride] = useState<BatchCandidate>();
  const courses = useResource<Course[]>('workflow', '/courses?limit=100', token, revision);
  const queue = useResource<Batch[]>('workflow', '/batches?limit=100&reviewOnly=true', token, revision);
  const officers = useResource<Officer[]>('workflow', '/delegations/officers', token, revision);
  const grants = useResource<Delegation[]>('workflow', '/delegations', token, revision);
  const detail = useResource<BatchDetail>('workflow', selected ? '/batches/' + selected : undefined, token, revision);
  const action = useAction(refresh);

  const now = Date.now();
  const stages = new Set([reviewStageFor[user.role]]);
  for (const grant of grants.data ?? []) {
    if (!grant.active || new Date(grant.startsAt).getTime() > now || new Date(grant.endsAt).getTime() <= now) continue;
    if (grant.fromOfficerId === user.id) stages.delete(reviewStageFor[user.role]);
    if (grant.toOfficerId === user.id) {
      const donor = officers.data?.find(officer => officer.id === grant.fromOfficerId);
      if (donor) stages.add(reviewStageFor[donor.role]);
    }
  }
  const batch = detail.data;
  const mayDecide = batch && stages.has(batch.status) && !batch.votes.some(vote => vote.stage === batch.status && vote.officerId === user.id);
  return <>
    <section className="panel">
      <h2>{user.role === 'state_office' ? 'Final approval queue' : 'Pending review queue'}</h2>
      <LoadMessage {...queue} />
      <LoadMessage {...grants} />
      {queue.data && <BatchTable batches={queue.data.filter(item => stages.has(item.status))} courses={courses.data} selected={selected} select={select} />}
    </section>
    <LoadMessage {...detail} />
    {batch && <section className="panel">
      <BatchSummary batch={batch} override={user.role === 'state_office' && batch.status === 'state_review' ? setOverride : undefined} />
      {mayDecide && <form className="form decision" key={batch.id + batch.status} onSubmit={async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const decision = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') ?? 'approve';
        const reason = String(new FormData(form).get('reason')).trim();
        if (!reason && decision !== 'approve') { action.setError('Enter a reason to return or reject the batch.'); return; }
        const result = await action.run(() => json('workflow', '/batches/' + batch.id + '/decisions', {
          token, method: 'POST', data: { decision, stage: batch.status, ...(reason ? { reason } : {}) },
        }), 'Decision recorded.');
        if (result && form.isConnected) form.reset();
      }}>
        <label>Decision reason<textarea name="reason" maxLength={1500} placeholder="Required when returning or rejecting a batch" /></label>
        <div className="inline">
          <button value="approve" disabled={action.pending}>Approve</button>
          <button value="return" className="secondary" disabled={action.pending}>Return</button>
          <button value="reject" className="secondary danger" disabled={action.pending}>Reject</button>
        </div>
      </form>}
      {batch.votes.some(vote => vote.stage === batch.status && vote.officerId === user.id) && <p>Your vote is recorded for this stage.</p>}
      <Feedback action={action} />
    </section>}
    {override && batch && <OverrideDialog candidate={override} batch={batch} token={token} refresh={refresh} onClose={() => setOverride(undefined)} />}
  </>;
}
