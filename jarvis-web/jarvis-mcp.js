#!/usr/bin/env node
'use strict';
// MCP stdio server that lets every OpenClaw surface (dashboard chat, CLI, future channels) use Jarvis's laptop tools.
// It forwards to jarvis-web's loopback-only internal API (secret in ~/jarvis-web/.internal), so there is one implementation.
// Image tools (camera_look, screenshots, webcam) are deliberately not exposed here.
const fs = require('fs'), path = require('path'), http = require('http');
const DIR = __dirname, PORT = parseInt(process.env.JW_PORT || '8787', 10);
const secret = () => { try { return fs.readFileSync(path.join(DIR, '.internal'), 'utf8').trim(); } catch (_) { return ''; } };
const log = (...a) => process.stderr.write('[jarvis-mcp] ' + a.join(' ') + '\n');

function call(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, agent: false, timeout: 120000,
      headers: { 'x-jarvis-internal': secret(), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, res => {
      let out = ''; res.setEncoding('utf8'); res.on('data', d => { out += d; });
      res.on('end', () => { try { const j = JSON.parse(out); if (res.statusCode >= 400) reject(new Error(j.error || 'HTTP ' + res.statusCode)); else resolve(j); } catch (e) { reject(new Error('bad reply from Jarvis (HTTP ' + res.statusCode + ')')); } });
    });
    req.on('timeout', () => req.destroy(new Error('Jarvis did not answer in time')));
    req.on('error', e => reject(new Error(e.code === 'ECONNREFUSED' ? 'Jarvis (jarvis-web) is not running' : e.message)));
    if (data) req.write(data); req.end();
  });
}

const send = o => process.stdout.write(JSON.stringify(o) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(m) {
  const { id, method, params } = m;
  if (method === 'initialize') return reply(id, {
    protocolVersion: (params && params.protocolVersion) || '2025-06-18',
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'jarvis', version: '1.0.0' },
    instructions: 'Tools for the owner\'s laptop and its Jarvis HUD: show things on the laptop screen (YouTube, web pages, notes), control media, volume, brightness, keyboard light, reminders, room camera view and away mode, home network checks, Bluetooth, Wake-on-LAN, and jarvis_say to speak out loud in the room.',
  });
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    try { const j = await call('GET', '/internal/tools'); return reply(id, { tools: j.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters || { type: 'object', properties: {} } })) }); }
    catch (e) { return fail(id, -32603, e.message); }
  }
  if (method === 'tools/call') {
    const name = params && params.name, args = (params && params.arguments) || {};
    try { const j = await call('POST', '/internal/tool', { name, arguments: args }); return reply(id, { content: [{ type: 'text', text: String(j.text || '') }], isError: !!j.error }); }
    catch (e) { return reply(id, { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true }); }
  }
  if (id !== undefined && id !== null) {
    if (method === 'resources/list') return reply(id, { resources: [] });
    if (method === 'prompts/list') return reply(id, { prompts: [] });
    return fail(id, -32601, 'Method not found: ' + method);
  }
  // notifications (initialized, cancelled, ...) need no answer
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
    let m; try { m = JSON.parse(line); } catch (_) { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    for (const msg of Array.isArray(m) ? m : [m]) handle(msg).catch(e => log('error', e.message));
  }
});
process.stdin.on('end', () => process.exit(0));
