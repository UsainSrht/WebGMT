// Headless Chrome over the DevTools protocol, for the browser test and the benchmark. No packages needed.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** @param {{ chrome?: string, headed?: boolean }} opts chrome: path of the browser */
export async function openChrome(opts = {}) {
  const exe = opts.chrome ?? [
    process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => p && existsSync(p))
  if (!exe) throw new Error('Chrome not found: pass --chrome <path> or set CHROME.')
  const profile = mkdtempSync(path.join(os.tmpdir(), 'webgmt-chrome-'))
  const port = 9300 + Math.floor(Math.random() * 600)
  const flags = [opts.headed ? null : '--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1200,800', 'about:blank'].filter(Boolean)
  const chrome = spawn(exe, flags, { stdio: 'ignore' })
  const close = () => { try { chrome.kill() } catch { /* gone */ } try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }) } catch { /* locked */ } }
  process.on('exit', close)

  let tabs
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500))
    try { tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (tabs.some((t) => t.type === 'page')) break } catch { /* not up yet */ }
  }
  if (!tabs) throw new Error('could not start Chrome')
  const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).Browser
  const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const waiting = new Map()
  const errors = []   // uncaught errors of the page
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id) }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
  }
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; waiting.set(i, res); ws.send(JSON.stringify({ id: i, method, params })) })
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400))
    return r.result?.result?.value
  }
  /** Waits until the expression is true. */
  const until = async (expression, seconds = 15) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end;) { if (await ev(expression).catch(() => false)) return; await new Promise((r) => setTimeout(r, 100)) }
    throw new Error(`timeout waiting for ${expression}`)
  }
  await send('Runtime.enable')
  await send('Page.enable')
  return { pid: chrome.pid, version, send, ev, until, errors, close }
}
