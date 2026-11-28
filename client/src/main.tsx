import { StrictMode, useCallback, useState, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { json, useLiveEvents, type Session } from './api';
import { CourseEditor, DelegationScreen } from './administration';
import { CentreScreen, ReviewQueue } from './batches';
import { CandidateScreen, StateCertificates, StateCorrections } from './certificates';
import { Feedback, useAction } from './components';
import { type ScreenProps } from './models';
import { PublicVerify } from './verify';
import './styles.css';

const demos = [
  ['centre', 'Training centre'], ['district1', 'District officer 1'], ['district2', 'District officer 2'],
  ['district3', 'District officer 3'], ['quality', 'Quality officer'], ['state', 'State office'],
  ['candidate1', 'Candidate 1'], ['candidate2', 'Candidate 2'],
] as const;
const demoAddress = (account: string) => account + '@skillpass.test';
const storageKey = 'skillpass.session';
const defaultDemoPassword = 'SkillPass-demo-2026';

function readSession(): Session | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as Session | null;
    return value?.token && value.user?.id ? value : null;
  } catch { return null; }
}

function LoginScreen({ onLogin }: { onLogin: (session: Session) => void }) {
  const [account, setAccount] = useState<string>('centre');
  const [email, setEmail] = useState(demoAddress('centre'));
  const [password, setPassword] = useState(defaultDemoPassword);
  const action = useAction();
  return <section className="login">
    <h1>Sign in to SkillPass</h1>
    <form className="panel form" onSubmit={async event => {
      event.preventDefault();
      const session = await action.run(() => json<Session>('workflow', '/auth/login', {
        method: 'POST', data: { email, password },
      }));
      if (session) onLogin(session);
    }}>
      <label>Demo role
        <select value={account} onChange={event => {
          const next = event.target.value;
          setAccount(next);
          setEmail(demoAddress(next));
          setPassword(defaultDemoPassword);
        }}>{demos.map(([value, title]) => <option key={value} value={value}>{title}</option>)}</select>
      </label>
      <label>Email<input type="email" autoComplete="username" value={email} required onChange={event => setEmail(event.target.value)} /></label>
      <label>Password<input type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} /></label>
      <div><button disabled={action.pending}>{action.pending ? 'Signing in…' : 'Sign in'}</button></div>
      <Feedback action={action} />
    </form>
  </section>;
}

type Tab = [title: string, component: ComponentType<ScreenProps>];
const reviewTabs: Tab[] = [['Review queue', ReviewQueue], ['Leave delegation', DelegationScreen]];
const workspaces: Record<Session['user']['role'], { title: string; tabs: Tab[] }> = {
  centre: { title: 'Training centre', tabs: [['Batches', CentreScreen]] },
  district_officer: { title: 'District officer', tabs: reviewTabs },
  quality_officer: { title: 'Quality officer', tabs: reviewTabs },
  state_office: { title: 'State office', tabs: [
    ['Course rules', CourseEditor], ['Final approval', ReviewQueue], ['Certificates', StateCertificates], ['Corrections', StateCorrections],
  ] },
  candidate: { title: 'Candidate', tabs: [['My certificates', CandidateScreen]] },
};

function Workspace({ session, signOut }: { session: Session; signOut: () => void }) {
  const [revision, setRevision] = useState(0);
  const [activeTab, setActiveTab] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const live = useLiveEvents(session.token, refresh, signOut);
  const { title, tabs } = workspaces[session.user.role];
  const Screen = tabs[activeTab]?.[1];
  return <>
    <div className="page-heading">
      <div><h1>{title}</h1><p className="muted">{session.user.name} · {session.user.email}</p></div>
      <span className={live === 'Live' ? 'live' : 'muted'} role="status">{live === 'Live' ? 'Live updates' : live}</span>
    </div>
    {tabs.length > 1 && <nav className="tabs" aria-label="Workspace">
      {tabs.map(([name], index) => <button type="button" key={name} aria-current={index === activeTab ? 'page' : undefined}
        onClick={() => setActiveTab(index)}>{name}</button>)}
    </nav>}
    {Screen && <Screen session={session} revision={revision} refresh={refresh} />}
  </>;
}

function App() {
  const [session, setSession] = useState(readSession);
  const path = window.location.pathname;
  const publicPage = path === '/verify' || path.startsWith('/verify/');
  const certNumber = /^\/verify\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/?$/.exec(path)?.[1] ?? '';
  const signOut = useCallback(() => {
    sessionStorage.removeItem(storageKey);
    setSession(null);
  }, []);
  return <>
    <header className="site-header">
      <div className="wrapper header-content">
        <a href="/" className="brand">SkillPass</a>
        <nav className="inline" aria-label="Main navigation">
          <a href="/verify" aria-current={publicPage ? 'page' : undefined}>Public verify</a>
          {session && <button type="button" className="secondary compact" onClick={() => {
            signOut();
            if (publicPage) window.location.assign('/');
          }}>Switch role</button>}
        </nav>
      </div>
    </header>
    <main className="wrapper">
      {publicPage ? <PublicVerify certNumber={certNumber} />
        : session ? <Workspace key={session.user.id} session={session} signOut={signOut} />
        : <LoginScreen onLogin={value => { sessionStorage.setItem(storageKey, JSON.stringify(value)); setSession(value); }} />}
    </main>
  </>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
