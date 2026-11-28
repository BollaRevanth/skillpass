import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const backends = {
  workflow: process.env.WORKFLOW_PROXY_TARGET ?? 'http://127.0.0.1:4001',
  issuance: process.env.ISSUANCE_PROXY_TARGET ?? 'http://127.0.0.1:4002',
  verification: process.env.VERIFICATION_PROXY_TARGET ?? 'http://127.0.0.1:4003',
};
const proxy = Object.fromEntries(Object.entries(backends).map(([service, target]) => {
  const prefix = '/gateway/' + service;
  return [prefix + '/api/', { target, rewrite: (path: string) => path.slice(prefix.length) }];
}));

export default defineConfig({ plugins: [react()], server: { proxy }, preview: { proxy } });
