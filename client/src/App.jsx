import { useState, useEffect, useRef } from 'react'

const API = import.meta.env.DEV ? 'http://localhost:3001' : ''
const WS_URL = import.meta.env.DEV
  ? 'ws://localhost:3001'
  : `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------

const C = {
  pass: '#22c55e', fail: '#ef4444', warning: '#f59e0b',
  critical: '#dc2626', high: '#f97316', medium: '#f59e0b', low: '#9ca3af',
  bg: '#f3f4f6', sidebar: '#1f2937', card: '#fff', text: '#111827', muted: '#6b7280',
  accent: '#6366f1', border: '#e5e7eb', terminal: '#0f172a',
}

// ---------------------------------------------------------------------------
// Small reusable components
// ---------------------------------------------------------------------------

function Badge({ label, color }) {
  return <span style={{ display: 'inline-block', padding: '4px 12px', borderRadius: 12, fontSize: 12, fontWeight: 700, color: '#fff', background: color, marginRight: 6 }}>{label}</span>
}

function ScoreCircle({ score }) {
  const color = score > 80 ? C.pass : score > 50 ? C.warning : C.fail
  return (
    <div style={{ width: 110, height: 110, borderRadius: '50%', background: color, display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 10px' }}>
      <span style={{ fontSize: 36, fontWeight: 800, color: '#fff' }}>{score}</span>
    </div>
  )
}

function BugCard({ bug }) {
  const bc = C[bug.severity] || C.low
  return (
    <div style={{ background: C.card, borderLeft: `5px solid ${bc}`, borderRadius: 8, padding: '14px 18px', marginBottom: 10, boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <Badge label={bug.severity} color={bc} />
        <span style={{ fontWeight: 700, fontSize: 14, color: C.text }}>{bug.title}</span>
      </div>
      <div style={{ fontSize: 13, color: '#374151', marginBottom: 4 }}>{bug.description}</div>
      {bug.evidence && <div style={{ fontSize: 12, color: C.muted }}><b>Evidence:</b> {bug.evidence}</div>}
      {bug.recommendation && <div style={{ fontSize: 12, color: C.accent, marginTop: 2 }}><b>Fix:</b> {bug.recommendation}</div>}
    </div>
  )
}

function Table({ headers, children }) {
  return (
    <div style={{ overflowX: 'auto', borderRadius: 8, border: `1px solid ${C.border}` }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead>
          <tr style={{ background: '#f9fafb', borderBottom: `2px solid ${C.border}` }}>
            {headers.map((h, i) => <th key={i} style={{ padding: '8px 12px', textAlign: 'left', fontSize: 11, color: C.muted, textTransform: 'uppercase', letterSpacing: 0.5 }}>{h}</th>)}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

const labelStyle = { display: 'block', fontSize: 11, color: C.muted, marginBottom: 4, textTransform: 'uppercase', letterSpacing: 0.5, fontWeight: 600 }
const inputStyle = { width: '100%', padding: '8px 12px', borderRadius: 6, border: `1px solid ${C.border}`, fontSize: 13, outline: 'none', boxSizing: 'border-box' }

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export default function App() {
  // Form state
  const [url, setUrl] = useState('')
  const [instruction, setInstruction] = useState('')
  const [figmaUrl, setFigmaUrl] = useState('')
  const [prdFile, setPrdFile] = useState(null)
  const [eventSpec, setEventSpec] = useState(null)
  const [designs, setDesigns] = useState(null)

  // Run state
  const [running, setRunning] = useState(false)
  const [paused, setPaused] = useState(false)
  const [runId, setRunId] = useState(null)
  const [logs, setLogs] = useState([])
  const [report, setReport] = useState(null)
  const [error, setError] = useState(null)
  const [tab, setTab] = useState('logs')
  const [testCases, setTestCases] = useState([])
  const [runMeta, setRunMeta] = useState(null) // { url, instruction, timestamp }

  const logRef = useRef(null)

  // WebSocket
  useEffect(() => {
    const ws = new WebSocket(WS_URL)

    ws.onmessage = (e) => {
      const d = JSON.parse(e.data)
      if (d.type === 'log') setLogs(prev => [...prev, d.message])
      if (d.type === 'test_cases') { setTestCases(d.testCases); setTab('logs') }
      if (d.type === 'paused') setPaused(true)
      if (d.type === 'complete') { setReport(d.report); setRunning(false); setPaused(false); setTab('overview') }
      if (d.type === 'error') { setError(d.message); setRunning(false); setPaused(false) }
    }

    return () => ws.close()
  }, [])

  // Auto-scroll logs
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [logs])

  // Start run
  async function startRun() {
    if (!url) return
    setRunning(true); setLogs([]); setReport(null); setError(null); setTab('logs')
    setTestCases([]); setPaused(false)
    setRunMeta({ url, instruction, timestamp: new Date().toISOString() })

    try {
      const fd = new FormData()
      fd.append('url', url)
      fd.append('instruction', instruction)
      if (figmaUrl) fd.append('figmaUrl', figmaUrl)
      if (prdFile) fd.append('prd', prdFile)
      if (eventSpec) fd.append('eventSpec', eventSpec)
      if (designs) [...designs].forEach(f => fd.append('designs', f))

      const res = await fetch(`${API}/api/run`, { method: 'POST', body: fd })
      const data = await res.json()
      if (data.runId) setRunId(data.runId)
      if (data.error) { setError(data.error); setRunning(false) }
    } catch (err) {
      setError(err.message); setRunning(false)
    }
  }

  // Derived data from report
  const bugs = report?.bugs || []
  const ga4 = report?.ga4_validation || []
  const apis = report?.api_validation || []
  const errs = report?.console_errors_summary || { count: 0, critical: [], warnings: [] }
  const recs = report?.recommendations || []
  const tcs = report?.test_case_results || []

  const navItems = [
    { id: 'logs', label: 'Live Logs' },
    { id: 'overview', label: 'Overview', off: !report },
    { id: 'bugs', label: `Bugs (${bugs.length})`, off: !report },
    { id: 'ga4', label: `GA4 Events (${ga4.length})`, off: !report },
    { id: 'api', label: `API Calls (${apis.length})`, off: !report },
    { id: 'errors', label: `Console Errors (${errs.count || 0})`, off: !report },
    { id: 'recs', label: `Recommendations (${recs.length})`, off: !report },
    { id: 'tests', label: `Test Cases (${tcs.length})`, off: !report },
  ]

  function logColor(line) {
    if (line.includes('Error') || line.includes('✗')) return '#f87171'
    if (line.includes('✓') || line.toLowerCase().includes('pass')) return '#4ade80'
    if (line.includes('[')) return '#93c5fd'
    return '#e2e8f0'
  }

  return (
    <div style={{ display: 'flex', height: '100vh', fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif", margin: 0, background: C.bg }}>

      {/* ── Sidebar ── */}
      <div style={{ width: 240, background: C.sidebar, flexShrink: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto' }}>
        <div style={{ padding: '20px 18px 16px', borderBottom: '1px solid #374151' }}>
          <div style={{ color: '#fff', fontSize: 16, fontWeight: 700 }}>great.cards QA Tool</div>
          <div style={{ color: '#9ca3af', fontSize: 11, marginTop: 3 }}>AI-Powered QA Automation</div>
        </div>

        <div style={{ padding: '10px 0', flex: 1 }}>
          {navItems.map(n => (
            <button key={n.id} onClick={() => !n.off && setTab(n.id)} style={{
              display: 'block', width: '100%', padding: '10px 18px', border: 'none',
              background: tab === n.id ? '#374151' : 'transparent',
              color: n.off ? '#4b5563' : '#d1d5db', fontSize: 13, textAlign: 'left',
              cursor: n.off ? 'default' : 'pointer',
              borderLeft: tab === n.id ? '3px solid #6366f1' : '3px solid transparent',
            }}>
              {n.label}
            </button>
          ))}
        </div>

        {report && (
          <div style={{ padding: '16px 18px', borderTop: '1px solid #374151' }}>
            <ScoreCircle score={report.overall_score || 0} />
            <div style={{ textAlign: 'center', color: '#d1d5db', fontSize: 12 }}>Overall Score</div>
          </div>
        )}
      </div>

      {/* ── Main ── */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>

        {/* ── Form bar ── */}
        <div style={{ background: C.card, borderBottom: `1px solid ${C.border}`, padding: '16px 24px', boxShadow: '0 1px 3px rgba(0,0,0,0.04)' }}>
          {/* Row 1: URL + Instruction + Button */}
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 100%' }}>
              <label style={labelStyle}>Target URL *</label>
              <input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://staging-url.com" style={inputStyle} />
            </div>
          </div>

          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: 10 }}>
            <div style={{ flex: '2 1 350px' }}>
              <label style={labelStyle}>What to test *</label>
              <textarea value={instruction} onChange={e => setInstruction(e.target.value)} rows={3} placeholder="test the homepage and beat my card flow" style={{ ...inputStyle, resize: 'vertical' }} />
            </div>
            <div style={{ flex: '1 1 200px' }}>
              <label style={labelStyle}>Figma URL (optional)</label>
              <input value={figmaUrl} onChange={e => setFigmaUrl(e.target.value)} placeholder="https://figma.com/..." style={inputStyle} />
            </div>
          </div>

          {/* Row 2: File uploads + Run button */}
          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: 12 }}>
            <div>
              <label style={labelStyle}>PRD / Scope Doc</label>
              <input type="file" accept=".txt,.pdf,.docx" onChange={e => setPrdFile(e.target.files[0] || null)} style={{ fontSize: 12, color: C.muted }} />
            </div>
            <div>
              <label style={labelStyle}>Event Spec Excel</label>
              <input type="file" accept=".xlsx" onChange={e => setEventSpec(e.target.files[0] || null)} style={{ fontSize: 12, color: C.muted }} />
            </div>
            <div>
              <label style={labelStyle}>Design Screenshots</label>
              <input type="file" accept=".png,.jpg,.jpeg" multiple onChange={e => setDesigns(e.target.files.length ? e.target.files : null)} style={{ fontSize: 12, color: C.muted }} />
            </div>
            <button onClick={startRun} disabled={running || !url} style={{
              padding: '9px 28px', borderRadius: 6, border: 'none', background: running ? '#9ca3af' : C.accent,
              color: '#fff', fontSize: 13, fontWeight: 700, cursor: running ? 'not-allowed' : 'pointer',
              whiteSpace: 'nowrap', height: 38, marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8,
            }}>
              {running && <span style={{ display: 'inline-block', width: 14, height: 14, border: '2px solid rgba(255,255,255,0.3)', borderTopColor: '#fff', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />}
              {running ? 'Running...' : 'Run QA'}
            </button>
          </div>
        </div>

        {/* ── Content ── */}
        <div style={{ flex: 1, overflow: 'auto', padding: 24 }}>

          {/* Spinner keyframes */}
          <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>

          {/* Error banner */}
          {error && (
            <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: 16, marginBottom: 16, color: C.fail, fontSize: 13 }}>
              <b>Error:</b> {error}
            </div>
          )}

          {/* ── Logs ── */}
          {tab === 'logs' && (
            <div ref={logRef} style={{ background: C.terminal, borderRadius: 10, padding: 16, fontFamily: "'Consolas','Monaco','Courier New',monospace", fontSize: 12, color: '#e2e8f0', minHeight: 400, maxHeight: 'calc(100vh - 280px)', overflow: 'auto', lineHeight: 1.7 }}>
              {logs.length === 0 && !running && <div style={{ color: '#475569' }}>Logs will appear here when you start a QA run...</div>}
              {logs.map((l, i) => <div key={i} style={{ color: logColor(l) }}>{l}</div>)}
              {paused && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ color: '#f59e0b', marginBottom: 8 }}>Test cases generated. Review them below and click Continue to proceed.</div>
                  {testCases.length > 0 && (
                    <div style={{ background: '#1e293b', borderRadius: 6, padding: 10, marginBottom: 10, maxHeight: 200, overflow: 'auto', fontSize: 11 }}>
                      {testCases.slice(0, 15).map((tc, i) => (
                        <div key={i} style={{ color: '#94a3b8', padding: '2px 0' }}>
                          <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{tc.id}</span> {tc.title} <span style={{ color: '#64748b' }}>({tc.type}, {tc.priority})</span>
                        </div>
                      ))}
                      {testCases.length > 15 && <div style={{ color: '#64748b', marginTop: 4 }}>+ {testCases.length - 15} more test cases...</div>}
                    </div>
                  )}
                  <button onClick={async () => { setPaused(false); await fetch(`${API}/api/continue/${runId}`, { method: 'POST' }); }} style={{
                    padding: '8px 24px', borderRadius: 6, border: 'none', background: '#22c55e',
                    color: '#fff', fontSize: 13, fontWeight: 700, cursor: 'pointer',
                  }}>Continue</button>
                </div>
              )}
              {running && !paused && <div style={{ color: C.accent }}>{'>'} Running...</div>}
            </div>
          )}

          {/* ── Overview ── */}
          {tab === 'overview' && report && (
            <div>
              {runMeta && (
                <div style={{ background: '#f8fafc', border: `1px solid ${C.border}`, borderRadius: 8, padding: '14px 18px', marginBottom: 20, fontSize: 13, color: C.muted }}>
                  <div><b style={{ color: C.text }}>Tested:</b> {runMeta.url}</div>
                  <div style={{ marginTop: 4 }}><b style={{ color: C.text }}>Instruction:</b> {runMeta.instruction}</div>
                  <div style={{ marginTop: 4 }}><b style={{ color: C.text }}>Run at:</b> {new Date(runMeta.timestamp).toLocaleString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
                </div>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 20 }}>
                <Badge label={`${bugs.length} Bugs`} color={bugs.length > 0 ? C.fail : C.pass} />
                <Badge label={`${ga4.length} Events`} color={C.accent} />
                <Badge label={`${apis.length} APIs`} color="#3b82f6" />
                <Badge label={`${errs.count || 0} Errors`} color={(errs.count || 0) > 0 ? C.warning : C.pass} />
              </div>
              <ScoreCircle score={report.overall_score || 0} />
              <div style={{ textAlign: 'center', fontSize: 14, color: C.muted, marginBottom: 24 }}>
                Status: <b style={{ color: report.overall_status === 'pass' ? C.pass : report.overall_status === 'fail' ? C.fail : C.warning }}>{(report.overall_status || 'unknown').toUpperCase()}</b>
              </div>
              {bugs.length > 0 && (
                <>
                  <h3 style={{ fontSize: 16, marginBottom: 12 }}>Top Bugs</h3>
                  {bugs.slice(0, 3).map((b, i) => <BugCard key={i} bug={b} />)}
                  {bugs.length > 3 && <div style={{ fontSize: 12, color: C.muted }}>+ {bugs.length - 3} more — see Bugs tab</div>}
                </>
              )}
              {recs.length > 0 && (
                <div style={{ marginTop: 20 }}>
                  <h3 style={{ fontSize: 16, marginBottom: 8 }}>Recommendations</h3>
                  <ul style={{ paddingLeft: 18 }}>{recs.map((r, i) => <li key={i} style={{ fontSize: 13, color: '#374151', padding: '3px 0' }}>{typeof r === 'string' ? r : JSON.stringify(r)}</li>)}</ul>
                </div>
              )}
            </div>
          )}

          {/* ── Bugs ── */}
          {tab === 'bugs' && report && (
            <div>
              <h3 style={{ fontSize: 18, marginBottom: 14 }}>Bugs ({bugs.length})</h3>
              {bugs.length === 0 ? <div style={{ color: C.pass }}>No bugs detected.</div> : bugs.map((b, i) => <BugCard key={i} bug={b} />)}
            </div>
          )}

          {/* ── GA4 ── */}
          {tab === 'ga4' && report && (
            <div>
              <h3 style={{ fontSize: 18, marginBottom: 14 }}>GA4 Events ({ga4.length})</h3>
              <Table headers={['Event', 'Status', 'Fired', 'Issues']}>
                {ga4.map((v, i) => (
                  <tr key={i} style={{ background: v.status === 'pass' ? '#f0fdf4' : v.status === 'fail' ? '#fef2f2' : '#fffbeb' }}>
                    <td style={{ padding: '8px 12px', fontWeight: 600 }}>{v.event_name}</td>
                    <td style={{ padding: '8px 12px' }}><Badge label={v.status.toUpperCase()} color={C[v.status] || C.warning} /></td>
                    <td style={{ padding: '8px 12px', textAlign: 'center' }}>{v.times_fired}</td>
                    <td style={{ padding: '8px 12px', fontSize: 12, color: C.muted }}>{(v.issues || []).join('; ') || v.note || ''}</td>
                  </tr>
                ))}
              </Table>
            </div>
          )}

          {/* ── API ── */}
          {tab === 'api' && report && (
            <div>
              <h3 style={{ fontSize: 18, marginBottom: 14 }}>API Calls ({apis.length})</h3>
              <Table headers={['Method', 'URL', 'Code', 'Status', 'Issues']}>
                {apis.map((a, i) => (
                  <tr key={i}>
                    <td style={{ padding: '8px 12px', fontWeight: 600 }}>{a.method}</td>
                    <td style={{ padding: '8px 12px', fontSize: 12, maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.url}</td>
                    <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                      <span style={{ background: a.status_code >= 200 && a.status_code < 300 ? '#f0fdf4' : '#fef2f2', padding: '2px 8px', borderRadius: 6, fontSize: 12, fontWeight: 600 }}>{a.status_code}</span>
                    </td>
                    <td style={{ padding: '8px 12px' }}><Badge label={(a.status || '').toUpperCase()} color={C[a.status] || C.warning} /></td>
                    <td style={{ padding: '8px 12px', fontSize: 12, color: C.muted }}>{(a.issues || []).join('; ')}</td>
                  </tr>
                ))}
              </Table>
            </div>
          )}

          {/* ── Console Errors ── */}
          {tab === 'errors' && report && (
            <div>
              <h3 style={{ fontSize: 18, marginBottom: 14 }}>Console Errors ({errs.count || 0})</h3>
              {[...(errs.critical || []), ...(errs.warnings || [])].length > 0
                ? [...(errs.critical || []), ...(errs.warnings || [])].map((e, i) => (
                    <div key={i} style={{ padding: '8px 0', fontSize: 13, color: C.fail, borderBottom: `1px solid ${C.bg}` }}>
                      {typeof e === 'string' ? e : JSON.stringify(e)}
                    </div>
                  ))
                : <div style={{ color: C.pass, fontSize: 13 }}>No console errors.</div>
              }
            </div>
          )}

          {/* ── Recommendations ── */}
          {tab === 'recs' && report && (
            <div>
              <h3 style={{ fontSize: 18, marginBottom: 14 }}>Recommendations ({recs.length})</h3>
              {recs.length > 0
                ? <ul style={{ paddingLeft: 18 }}>{recs.map((r, i) => <li key={i} style={{ fontSize: 13, color: '#374151', padding: '4px 0' }}>{typeof r === 'string' ? r : JSON.stringify(r)}</li>)}</ul>
                : <div style={{ color: C.pass, fontSize: 13 }}>No additional recommendations.</div>
              }
            </div>
          )}

          {/* ── Test Cases ── */}
          {tab === 'tests' && report && (
            <div>
              <h3 style={{ fontSize: 18, marginBottom: 14 }}>Test Cases ({tcs.length})</h3>
              <Table headers={['ID', 'Title', 'Status', 'Reason']}>
                {tcs.map((t, i) => (
                  <tr key={i} style={{ background: t.status === 'pass' ? '#f0fdf4' : t.status === 'fail' ? '#fef2f2' : '#f9fafb' }}>
                    <td style={{ padding: '8px 12px', fontWeight: 600 }}>{t.id}</td>
                    <td style={{ padding: '8px 12px' }}>{t.title}</td>
                    <td style={{ padding: '8px 12px' }}><Badge label={(t.status || 'skip').toUpperCase()} color={t.status === 'pass' ? C.pass : t.status === 'fail' ? C.fail : C.low} /></td>
                    <td style={{ padding: '8px 12px', fontSize: 12, color: C.muted }}>{t.reason || ''}</td>
                  </tr>
                ))}
              </Table>
            </div>
          )}

        </div>
      </div>
    </div>
  )
}
