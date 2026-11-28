import { useState, type FormEvent } from 'react';
import { json, useResource } from './api';
import { Feedback, LoadMessage, Status, Table, useAction } from './components';
import { label, localDate, type Course, type Delegation, type Officer, type Rules, type ScreenProps } from './models';

export function DelegationScreen({ session, revision, refresh }: ScreenProps) {
  const { token, user } = session;
  const officers = useResource<Officer[]>('workflow', '/delegations/officers', token, revision);
  const delegations = useResource<Delegation[]>('workflow', '/delegations', token, revision);
  const action = useAction(refresh);
  const officerName = (id: string) => id === user.id ? 'You' : officers.data?.find(officer => officer.id === id)?.name ?? id;
  return <>
    <form className="panel form" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      const startsAt = new Date(String(data.get('startsAt')));
      const endsAt = new Date(String(data.get('endsAt')));
      if (endsAt <= startsAt) { action.setError('The end time must be after the start time.'); return; }
      const result = await action.run(() => json('workflow', '/delegations', {
        token, method: 'POST', data: { toOfficerId: data.get('toOfficerId'), startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() },
      }), 'Delegation recorded.');
      if (result) form.reset();
    }}>
      <h2>Leave delegation</h2>
      <LoadMessage {...officers} />
      <label>Delegate
        <select name="toOfficerId" required defaultValue="">
          <option value="" disabled>Select an officer</option>
          {officers.data?.map(officer => <option key={officer.id} value={officer.id}>{officer.name} · {label(officer.role)}</option>)}
        </select>
      </label>
      <div className="form-grid">
        <label>Starts at<input type="datetime-local" name="startsAt" required /></label>
        <label>Ends at<input type="datetime-local" name="endsAt" required /></label>
      </div>
      <div><button disabled={action.pending || !officers.data?.length}>Create delegation</button></div>
      <Feedback action={action} />
    </form>
    <section className="panel">
      <h2>Delegations</h2>
      <LoadMessage {...delegations} />
      {delegations.data?.length ? <Table columns={['From', 'To', 'Starts', 'Ends', 'Status']}>
        {delegations.data.map(grant => <tr key={grant.id}>
          <td>{officerName(grant.fromOfficerId)}</td><td>{officerName(grant.toOfficerId)}</td>
          <td>{localDate(grant.startsAt)}</td><td>{localDate(grant.endsAt)}</td>
          <td><Status value={!grant.active || Date.parse(grant.endsAt) <= Date.now() ? 'expired' :
            Date.parse(grant.startsAt) > Date.now() ? 'scheduled' : 'active'} /></td>
        </tr>)}
      </Table> : delegations.data && <p>No delegations yet.</p>}
    </section>
  </>;
}

const defaultRules: Rules = { minAttendance: 75, minMarks: 60, requiresPractical: false, minPracticalMarks: null };

function RuleForm({ course, token, refresh, onCreated }: {
  course?: Course; token: string; refresh: () => void; onCreated: (id: string) => void;
}) {
  const current = course?.ruleVersions[0];
  const initial = current?.rules ?? defaultRules;
  const [practical, setPractical] = useState(initial.requiresPractical);
  const action = useAction(refresh);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entries = new FormData(event.currentTarget);
    const rules: Rules = {
      minAttendance: Number(entries.get('minAttendance')), minMarks: Number(entries.get('minMarks')),
      requiresPractical: practical, minPracticalMarks: practical ? Number(entries.get('minPracticalMarks')) : null,
    };
    if (course) {
      await action.run(() => json('workflow', '/courses/' + course.id + '/rules', { token, method: 'POST', data: rules }),
        'New rule version published.');
    } else {
      const result = await action.run(() => json<Course>('workflow', '/courses', { token, method: 'POST',
        data: { code: entries.get('code'), name: entries.get('name'), rules } }), 'Course created.');
      if (result) onCreated(result.id);
    }
  }

  return <form className="panel form" onSubmit={submit}>
    <h2>{course ? 'Publish a rule version' : 'Create a course'}</h2>
    {current && <p>Current version <strong>v{current.version}</strong></p>}
    {!course && <div className="form-grid">
      <label>Course code<input name="code" required maxLength={64} /></label>
      <label>Course name<input name="name" required maxLength={160} /></label>
    </div>}
    <div className="form-grid">
      <label>Minimum attendance<input name="minAttendance" type="number" required min={0} max={100} step=".01" defaultValue={initial.minAttendance} /></label>
      <label>Minimum marks<input name="minMarks" type="number" required min={0} max={100} step=".01" defaultValue={initial.minMarks} /></label>
    </div>
    <label className="checkbox">
      <input type="checkbox" checked={practical} onChange={event => setPractical(event.target.checked)} /> Require practical marks
    </label>
    {practical && <label>Minimum practical marks
      <input name="minPracticalMarks" type="number" required min={0} max={100} step=".01" defaultValue={initial.minPracticalMarks ?? 60} />
    </label>}
    <div><button disabled={action.pending}>{course ? 'Publish next version' : 'Create course'}</button></div>
    <Feedback action={action} />
  </form>;
}

export function CourseEditor({ session, revision, refresh }: ScreenProps) {
  const courses = useResource<Course[]>('workflow', '/courses?limit=100', session.token, revision);
  const [selected, select] = useState('');
  const course = courses.data?.find(value => value.id === selected);
  return <>
    <section className="panel form">
      <h2>Course rules</h2>
      <LoadMessage {...courses} />
      <label>Course
        <select value={selected} onChange={event => select(event.target.value)}>
          <option value="">New course</option>
          {courses.data?.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}
        </select>
      </label>
    </section>
    {(!selected || course) && <RuleForm key={selected} token={session.token} course={course} refresh={refresh} onCreated={select} />}
  </>;
}
