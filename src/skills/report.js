const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const HTML_PATH = path.join(__dirname, '..', '..', 'outputs', 'report.html');
const SCREENSHOTS_DIR = path.join(__dirname, '..', '..', 'outputs', 'screenshots');

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Screenshot thumbnails — embed as base64 so the HTML is self-contained
// ---------------------------------------------------------------------------

function getScreenshots() {
  if (!fs.existsSync(SCREENSHOTS_DIR)) return [];
  return fs.readdirSync(SCREENSHOTS_DIR)
    .filter((f) => /\.(png|jpg|jpeg)$/i.test(f))
    .sort()
    .map((f) => {
      const fp = path.join(SCREENSHOTS_DIR, f);
      const ext = path.extname(f).slice(1).toLowerCase();
      const mime = ext === 'jpg' ? 'jpeg' : ext;
      const b64 = fs.readFileSync(fp).toString('base64');
      return { name: f, dataUri: `data:image/${mime};base64,${b64}` };
    });
}

// ---------------------------------------------------------------------------
// HTML generation
// ---------------------------------------------------------------------------

function generateHTML(analysis, capturedData, productSummary, testCases) {
  const ts = new Date().toISOString();
  const url = (capturedData && capturedData.url) || '';
  const productName = (productSummary && productSummary.product_name) || 'QA Report';
  const score = analysis.overall_score || 0;
  const status = analysis.overall_status || 'warning';

  const bugs = analysis.bugs || [];
  const ga4 = analysis.ga4_validation || [];
  const apis = analysis.api_validation || [];
  const consoleErrs = analysis.console_errors_summary || { count: 0, critical: [], warnings: [] };
  const tcResults = analysis.test_case_results || [];
  const recommendations = analysis.recommendations || [];
  const screenshots = getScreenshots();

  // Score gauge color
  const scoreColor = score > 80 ? '#22c55e' : score > 50 ? '#f59e0b' : '#ef4444';

  // Severity colors
  const sevColor = { critical: '#dc2626', high: '#f97316', medium: '#f59e0b', low: '#9ca3af' };
  const statusColor = { pass: '#22c55e', fail: '#ef4444', warning: '#f59e0b', skip: '#9ca3af' };

  // ── Bug cards ──────────────────────────────────────────────────────────
  const bugCards = bugs.map((b) => {
    const bc = sevColor[b.severity] || '#9ca3af';
    return `<div style="background:#fff;border-left:5px solid ${bc};border-radius:8px;padding:18px 20px;margin-bottom:12px;box-shadow:0 1px 3px rgba(0,0,0,0.06)">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px">
        <span style="display:inline-block;padding:3px 10px;border-radius:10px;font-size:11px;font-weight:700;color:#fff;background:${bc};text-transform:uppercase">${esc(b.severity)}</span>
        <span style="font-weight:700;font-size:15px;color:#111827">${esc(b.title)}</span>
      </div>
      <div style="font-size:13px;color:#374151;margin-bottom:6px">${esc(b.description)}</div>
      ${b.evidence ? `<div style="font-size:12px;color:#6b7280;margin-bottom:4px"><strong>Evidence:</strong> ${esc(b.evidence)}</div>` : ''}
      ${b.recommendation ? `<div style="font-size:12px;color:#6366f1"><strong>Fix:</strong> ${esc(b.recommendation)}</div>` : ''}
    </div>`;
  }).join('');

  // ── GA4 table rows ─────────────────────────────────────────────────────
  const ga4Rows = ga4.map((v) => {
    const bg = v.status === 'pass' ? '#f0fdf4' : v.status === 'fail' ? '#fef2f2' : '#fffbeb';
    const sc = statusColor[v.status] || '#9ca3af';
    const issues = (v.issues || []).join('; ');
    return `<tr style="background:${bg}">
      <td style="padding:8px 12px;font-weight:600;font-size:13px">${esc(v.event_name)}</td>
      <td style="padding:8px 12px"><span style="display:inline-block;padding:2px 10px;border-radius:10px;font-size:11px;font-weight:700;color:#fff;background:${sc}">${esc(v.status).toUpperCase()}</span></td>
      <td style="padding:8px 12px;font-size:13px;text-align:center">${v.times_fired}</td>
      <td style="padding:8px 12px;font-size:12px;color:#6b7280">${esc(issues || v.note || '')}</td>
    </tr>`;
  }).join('');

  // ── API table rows ─────────────────────────────────────────────────────
  const apiRows = apis.map((a) => {
    const sc = statusColor[a.status] || '#9ca3af';
    const codeBg = a.status_code >= 200 && a.status_code < 300 ? '#f0fdf4' : '#fef2f2';
    const issues = (a.issues || []).join('; ');
    return `<tr>
      <td style="padding:8px 12px;font-size:13px;font-weight:600">${esc(a.method)}</td>
      <td style="padding:8px 12px;font-size:12px;color:#374151;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.url)}</td>
      <td style="padding:8px 12px;text-align:center"><span style="background:${codeBg};padding:2px 8px;border-radius:6px;font-size:12px;font-weight:600">${a.status_code}</span></td>
      <td style="padding:8px 12px"><span style="display:inline-block;padding:2px 10px;border-radius:10px;font-size:11px;font-weight:700;color:#fff;background:${sc}">${esc(a.status).toUpperCase()}</span></td>
      <td style="padding:8px 12px;font-size:12px;color:#6b7280">${esc(issues)}</td>
    </tr>`;
  }).join('');

  // ── Console errors ─────────────────────────────────────────────────────
  const allConsoleErrs = [...(consoleErrs.critical || []), ...(consoleErrs.warnings || [])];
  // Also pull from capturedData directly if summary is sparse
  const rawConsoleErrs = (capturedData && capturedData.console_errors) || [];
  const consoleList = allConsoleErrs.length > 0
    ? allConsoleErrs.map((e) => `<div style="padding:6px 0;font-size:13px;color:#ef4444;border-bottom:1px solid #f3f4f6">${esc(typeof e === 'string' ? e : JSON.stringify(e))}</div>`).join('')
    : rawConsoleErrs.map((e) => {
        const loc = e.location ? `${e.location.url || ''}:${e.location.lineNumber || ''}` : '';
        return `<div style="padding:6px 0;font-size:13px;color:#ef4444;border-bottom:1px solid #f3f4f6">${esc(e.text)}${loc ? ` <span style="color:#9ca3af;font-size:11px">(${esc(loc)})</span>` : ''}</div>`;
      }).join('') || '<div style="color:#22c55e;font-size:13px">No console errors captured.</div>';

  // ── Test case results grouped by type ──────────────────────────────────
  const tcByType = {};
  for (const r of tcResults) {
    // find the original test case to get type
    const orig = testCases.find((tc) => tc.id === r.id);
    const type = (orig && orig.type) || 'other';
    if (!tcByType[type]) tcByType[type] = [];
    tcByType[type].push({ ...r, type });
  }

  const tcSections = Object.entries(tcByType).map(([type, results]) => {
    const rows = results.map((r) => {
      const sc = statusColor[r.status] || '#9ca3af';
      return `<tr>
        <td style="padding:6px 12px;font-size:13px;font-weight:600">${esc(r.id)}</td>
        <td style="padding:6px 12px;font-size:13px">${esc(r.title)}</td>
        <td style="padding:6px 12px"><span style="display:inline-block;padding:2px 10px;border-radius:10px;font-size:11px;font-weight:700;color:#fff;background:${sc}">${esc(r.status).toUpperCase()}</span></td>
        <td style="padding:6px 12px;font-size:12px;color:#6b7280">${esc(r.reason || '')}</td>
      </tr>`;
    }).join('');
    return `<h4 style="margin:18px 0 8px;font-size:14px;color:#6366f1;text-transform:uppercase;letter-spacing:0.5px">${esc(type)} (${results.length})</h4>
    <table style="width:100%;border-collapse:collapse;margin-bottom:8px">
      <thead><tr style="background:#f9fafb;border-bottom:2px solid #e5e7eb">
        <th style="padding:6px 12px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase">ID</th>
        <th style="padding:6px 12px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase">Title</th>
        <th style="padding:6px 12px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase">Status</th>
        <th style="padding:6px 12px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase">Reason</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  }).join('');

  // ── Screenshot thumbnails ──────────────────────────────────────────────
  const screenshotGrid = screenshots.length > 0
    ? screenshots.map((s, i) => `
      <div style="cursor:pointer;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,0.05)" onclick="openLightbox(${i})">
        <img src="${s.dataUri}" alt="${esc(s.name)}" style="width:100%;height:140px;object-fit:cover;display:block">
        <div style="padding:6px 8px;font-size:11px;color:#6b7280;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(s.name)}</div>
      </div>`).join('')
    : '<div style="color:#9ca3af;font-size:13px">No screenshots captured.</div>';

  // ── Screenshot data array for lightbox ─────────────────────────────────
  const screenshotDataJS = JSON.stringify(screenshots.map((s) => ({ name: s.name, src: s.dataUri })));

  // ── Recommendations ────────────────────────────────────────────────────
  const recsHTML = recommendations.length > 0
    ? recommendations.map((r) => `<li style="padding:4px 0;font-size:13px;color:#374151">${esc(typeof r === 'string' ? r : JSON.stringify(r))}</li>`).join('')
    : '<li style="color:#22c55e;font-size:13px">No additional recommendations.</li>';

  // Nav items
  const navItems = [
    { id: 'bugs', label: 'Bugs', count: bugs.length },
    { id: 'ga4', label: 'GA4 Events', count: ga4.length },
    { id: 'api', label: 'API Calls', count: apis.length },
    { id: 'console', label: 'Console', count: consoleErrs.count || rawConsoleErrs.length },
    { id: 'tests', label: 'Test Cases', count: tcResults.length },
    { id: 'screenshots', label: 'Screenshots', count: screenshots.length },
  ];
  const navHTML = navItems.map((n) =>
    `<a href="#${n.id}" style="display:block;padding:10px 18px;color:#d1d5db;text-decoration:none;font-size:13px;border-left:3px solid transparent;transition:all 0.15s" onmouseover="this.style.background='#374151';this.style.borderLeftColor='#6366f1'" onmouseout="this.style.background='transparent';this.style.borderLeftColor='transparent'">${n.label} <span style="float:right;background:#374151;padding:1px 8px;border-radius:10px;font-size:11px">${n.count}</span></a>`
  ).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${esc(productName)} — QA Report</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f3f4f6;color:#111827}
.sidebar{position:fixed;top:0;left:0;width:220px;height:100vh;background:#1f2937;padding:20px 0;overflow-y:auto;z-index:100}
.sidebar h2{color:#fff;font-size:15px;padding:0 18px 16px;border-bottom:1px solid #374151;margin-bottom:8px}
.main{margin-left:220px;padding:0}
.topbar{position:sticky;top:0;background:#fff;border-bottom:1px solid #e5e7eb;padding:12px 32px;display:flex;align-items:center;gap:20px;z-index:90;box-shadow:0 1px 3px rgba(0,0,0,0.04)}
.content{padding:28px 32px;max-width:1000px}
.section{margin-bottom:36px}
.section h3{font-size:18px;margin-bottom:14px;padding-bottom:8px;border-bottom:2px solid #e5e7eb}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,0.04)}
table{width:100%;border-collapse:collapse}
thead tr{background:#f9fafb;border-bottom:2px solid #e5e7eb}
th{padding:8px 12px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px}
.score-circle{width:80px;height:80px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:800;color:#fff;flex-shrink:0}
.badge{display:inline-block;padding:4px 14px;border-radius:14px;font-size:12px;font-weight:700;color:#fff;margin-right:6px}
.thumb-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px}
.lightbox{display:none;position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.85);z-index:999;align-items:center;justify-content:center;flex-direction:column}
.lightbox.open{display:flex}
.lightbox img{max-width:90vw;max-height:80vh;border-radius:8px;box-shadow:0 4px 24px rgba(0,0,0,0.4)}
.lightbox .close{position:absolute;top:20px;right:28px;color:#fff;font-size:32px;cursor:pointer}
.lightbox .nav{position:absolute;top:50%;transform:translateY(-50%);color:#fff;font-size:40px;cursor:pointer;padding:10px;user-select:none}
.lightbox .nav.prev{left:20px}
.lightbox .nav.next{right:20px}
.lightbox .caption{color:#d1d5db;font-size:13px;margin-top:10px}
@media(max-width:768px){
  .sidebar{display:none}
  .main{margin-left:0}
  .topbar{padding:10px 16px;flex-wrap:wrap}
  .content{padding:16px}
  .thumb-grid{grid-template-columns:repeat(auto-fill,minmax(140px,1fr))}
}
</style>
</head>
<body>

<!-- Sidebar -->
<div class="sidebar">
  <h2>${esc(productName)}</h2>
  ${navHTML}
</div>

<!-- Lightbox -->
<div class="lightbox" id="lightbox">
  <span class="close" onclick="closeLightbox()">&times;</span>
  <span class="nav prev" onclick="lbNav(-1)">&#8249;</span>
  <span class="nav next" onclick="lbNav(1)">&#8250;</span>
  <img id="lb-img" src="" alt="">
  <div class="caption" id="lb-caption"></div>
</div>

<div class="main">
  <!-- Top bar -->
  <div class="topbar">
    <div class="score-circle" style="background:${scoreColor}">${score}</div>
    <div>
      <div style="font-size:18px;font-weight:700">${esc(productName)}</div>
      <div style="font-size:12px;color:#6b7280">${esc(url)}</div>
    </div>
    <div style="margin-left:auto;display:flex;flex-wrap:wrap;gap:6px">
      <span class="badge" style="background:${bugs.length > 0 ? '#ef4444' : '#22c55e'}">${bugs.length} Bugs</span>
      <span class="badge" style="background:#6366f1">${ga4.length} Events</span>
      <span class="badge" style="background:#3b82f6">${apis.length} APIs</span>
      <span class="badge" style="background:${(consoleErrs.count || rawConsoleErrs.length) > 0 ? '#f59e0b' : '#22c55e'}">${consoleErrs.count || rawConsoleErrs.length} Errors</span>
    </div>
  </div>

  <div class="content">

    <!-- Bugs -->
    <div class="section" id="bugs">
      <h3>Bugs (${bugs.length})</h3>
      ${bugs.length > 0 ? bugCards : '<div style="color:#22c55e;font-size:14px">No bugs detected.</div>'}
    </div>

    <!-- GA4 Events -->
    <div class="section" id="ga4">
      <h3>GA4 Events (${ga4.length})</h3>
      <div class="card" style="padding:0;overflow:auto">
        <table>
          <thead><tr>
            <th>Event Name</th><th>Status</th><th style="text-align:center">Fired</th><th>Issues / Notes</th>
          </tr></thead>
          <tbody>${ga4Rows || '<tr><td colspan="4" style="padding:12px;color:#9ca3af">No events to show.</td></tr>'}</tbody>
        </table>
      </div>
    </div>

    <!-- API Calls -->
    <div class="section" id="api">
      <h3>API Calls (${apis.length})</h3>
      <div class="card" style="padding:0;overflow:auto">
        <table>
          <thead><tr>
            <th>Method</th><th>URL</th><th style="text-align:center">Code</th><th>Status</th><th>Issues</th>
          </tr></thead>
          <tbody>${apiRows || '<tr><td colspan="5" style="padding:12px;color:#9ca3af">No API calls captured.</td></tr>'}</tbody>
        </table>
      </div>
    </div>

    <!-- Console Errors -->
    <div class="section" id="console">
      <h3>Console Errors (${consoleErrs.count || rawConsoleErrs.length})</h3>
      <div class="card">${consoleList}</div>
    </div>

    <!-- Test Cases -->
    <div class="section" id="tests">
      <h3>Test Cases (${tcResults.length})</h3>
      <div class="card">${tcSections || '<div style="color:#9ca3af;font-size:13px">No test case results.</div>'}</div>
    </div>

    <!-- Screenshots -->
    <div class="section" id="screenshots">
      <h3>Screenshots (${screenshots.length})</h3>
      <div class="thumb-grid">${screenshotGrid}</div>
    </div>

    <!-- Recommendations -->
    ${recommendations.length > 0 ? `<div class="section"><h3>Recommendations</h3><div class="card"><ul style="padding-left:18px">${recsHTML}</ul></div></div>` : ''}

    <!-- Footer -->
    <div style="text-align:center;padding:24px 0;font-size:12px;color:#9ca3af;border-top:1px solid #e5e7eb;margin-top:16px">
      Generated by great.cards QA Tool &bull; ${esc(new Date(ts).toLocaleString())}
    </div>
  </div>
</div>

<script>
var ssData=${screenshotDataJS};
var lbIdx=0;
function openLightbox(i){lbIdx=i;var lb=document.getElementById('lightbox');lb.classList.add('open');showLbImage();}
function closeLightbox(){document.getElementById('lightbox').classList.remove('open');}
function lbNav(d){lbIdx=(lbIdx+d+ssData.length)%ssData.length;showLbImage();}
function showLbImage(){document.getElementById('lb-img').src=ssData[lbIdx].src;document.getElementById('lb-caption').textContent=ssData[lbIdx].name;}
document.addEventListener('keydown',function(e){var lb=document.getElementById('lightbox');if(!lb.classList.contains('open'))return;if(e.key==='Escape')closeLightbox();if(e.key==='ArrowLeft')lbNav(-1);if(e.key==='ArrowRight')lbNav(1);});
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

async function report(analysis, capturedData, productSummary, testCases) {
  if (!analysis) throw new Error('analysis is required');

  const html = generateHTML(
    analysis,
    capturedData || {},
    productSummary || {},
    testCases || []
  );

  const outputDir = path.dirname(HTML_PATH);
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(HTML_PATH, html, 'utf-8');

  console.log(`HTML report saved → outputs/report.html`);

  exec(`start "" "${path.resolve(HTML_PATH)}"`);
  console.log('Opening report in browser...');

  return path.resolve(HTML_PATH);
}

module.exports = { report };
