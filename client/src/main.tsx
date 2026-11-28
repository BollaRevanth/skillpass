import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <main>
      <h1>SkillPass</h1>
      <p>Certificate Issuance and Verification Platform</p>
    </main>
  </StrictMode>,
);
