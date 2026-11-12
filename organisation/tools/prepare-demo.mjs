// Adds the sample campus image to the demo academy. Run while the backend is running:
//   node organisation/tools/prepare-demo.mjs
import { readFile } from 'node:fs/promises';
const api = process.env.DEMO_API_URL || 'http://localhost:3000/api/org';
const loginResponse = await fetch(`${api}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'demo@growsmart.example', password: 'GrowSmart@123' }) });
if (!loginResponse.ok) throw Error('Demo login failed');
const { token } = await loginResponse.json();
const headers = { Authorization: `Bearer ${token}` };
const response = await fetch(`${api}/organisations/1/workspace`, { headers });
if (!response.ok) throw Error('Demo workspace unavailable');
const data = await response.json();
if (!data.media.length) {
  const form = new FormData();
  const campus = await readFile(new URL('../demo-campus.png', import.meta.url));
  form.append('file', new Blob([campus], { type: 'image/png' }), 'Demo campus illustration.png');
  const upload = await fetch(`${api}/organisations/1/media`, { method: 'POST', headers, body: form });
  if (!upload.ok) throw Error(await upload.text());
  console.log('Added the sample campus illustration to the demo academy.');
} else console.log('Demo media already exists; preserved current files.');
