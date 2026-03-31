const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const REPORT_PATH = path.join(__dirname, '..', 'outputs', 'event-report.json');
const RAW_PATH = path.join(__dirname, '..', 'outputs', 'raw-events.json');
const HTML_PATH = path.join(__dirname, '..', 'outputs', 'report.html');

// ---------------------------------------------------------------------------
// Escape HTML entities
// ---------------------------------------------------------------------------

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Build raw params HTML for collapsible section
// ---------------------------------------------------------------------------

function rawParamsHTML(eventName, rawEvents) {
  const matches = rawEvents.filter((e) => e.eventName === eventName);
  if (matches.length === 0) return '<em>No raw data found</em>';

  // Show the first match's params
  const params = matches[0].params;
  const rows = Object.entries(params)
    .map(
      ([k, v]) =>
        `<tr><td style="padding:4px 10px;font-weight:600;color:#374151;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:4px 10px;color:#6b7280;word-break:break-all">${esc(v)}</td></tr>`
    )
    .join('');

  return `<table style="width:100%;border-collapse:collapse;font-size:13px">${rows}</table>`;
}

// ---------------------------------------------------------------------------
// Generate full HTML
// ---------------------------------------------------------------------------

function generateHTML(report, rawEvents) {
  const { summary, validations } = report;
  const timestamp = summary.timestamp || new Date().toISOString();
  const url = summary.url || '';
  const totalRaw = summary.total_raw_events || rawEvents.length;

  // Badge helper
  function badge(label, count, color) {
    return `<span style="display:inline-block;padding:6px 16px;border-radius:20px;font-size:14px;font-weight:700;color:#fff;background:${color};margin-right:8px">${count} ${label}</span>`;
  }

  // Status badge for each event card
  function statusBadge(status) {
    const map = {
      pass: { bg: '#22c55e', label: 'PASS' },
      fail: { bg: '#ef4444', label: 'FAIL' },
      warning: { bg: '#f59e0b', label: 'WARNING' },
    };
    const s = map[status] || map.warning;
    return `<span style="display:inline-block;padding:4px 14px;border-radius:12px;font-size:12px;font-weight:700;color:#fff;background:${s.bg}">${s.label}</span>`;
  }

  // Event cards
  const cards = validations
    .map((v) => {
      const issuesHTML =
        v.issues && v.issues.length > 0
          ? `<div style="margin-top:10px">${v.issues
              .map(
                (issue) =>
                  `<div style="padding:4px 0;color:#ef4444;font-size:13px">&#x2022; ${esc(issue)}</div>`
              )
              .join('')}</div>`
          : '<div style="margin-top:10px;color:#22c55e;font-size:13px">No issues found</div>';

      const paramsCheckedHTML =
        v.params_checked && v.params_checked.length > 0
          ? `<div style="margin-top:6px;font-size:12px;color:#9ca3af">Checked: ${v.params_checked.map((p) => esc(p)).join(', ')}</div>`
          : '';

      const rawSection = rawParamsHTML(v.event_name, rawEvents);

      return `
      <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,0.06)">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
          <div>
            <span style="font-size:18px;font-weight:700;color:#111827">${esc(v.event_name)}</span>
            <span style="margin-left:12px;font-size:13px;color:#6b7280">Fired ${v.times_fired}x</span>
          </div>
          ${statusBadge(v.status)}
        </div>
        ${v.note ? `<div style="margin-top:8px;font-size:13px;color:#6b7280">${esc(v.note)}</div>` : ''}
        ${issuesHTML}
        ${paramsCheckedHTML}
        <details style="margin-top:14px">
          <summary style="cursor:pointer;font-size:13px;font-weight:600;color:#6366f1;user-select:none">Raw Params</summary>
          <div style="margin-top:8px;background:#f9fafb;border-radius:8px;padding:12px;max-height:300px;overflow:auto">
            ${rawSection}
          </div>
        </details>
      </div>`;
    })
    .join('');

  // Raw event log table rows
  const rawTableRows = rawEvents
    .map((e, i) => {
      const p = e.params || {};
      const bg = i % 2 === 0 ? '#fff' : '#f9fafb';
      return `<tr style="background:${bg}">
        <td style="padding:8px 12px;font-size:13px;color:#374151">${i + 1}</td>
        <td style="padding:8px 12px;font-size:13px;font-weight:600;color:#111827">${esc(p['en'] || e.eventName || '')}</td>
        <td style="padding:8px 12px;font-size:13px;color:#6b7280">${esc(p['tid'] || '')}</td>
        <td style="padding:8px 12px;font-size:13px;color:#6b7280;max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p['dl'] || '')}</td>
        <td style="padding:8px 12px;font-size:13px;color:#6b7280">${esc(p['tfd'] ? p['tfd'] + 'ms' : '')}</td>
      </tr>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>great.cards QA Report</title>
</head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f3f4f6;color:#111827">
  <div style="max-width:960px;margin:0 auto;padding:32px 20px">

    <!-- Header -->
    <div style="background:#fff;border-radius:16px;padding:32px;margin-bottom:24px;box-shadow:0 1px 3px rgba(0,0,0,0.06)">
      <h1 style="margin:0 0 4px;font-size:28px;color:#111827">great.cards QA Report</h1>
      <div style="font-size:14px;color:#6b7280;margin-bottom:16px">
        URL: <a href="${esc(url)}" style="color:#6366f1">${esc(url)}</a>
        &nbsp;&bull;&nbsp; ${esc(new Date(timestamp).toLocaleString())}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
        ${badge('Total', totalRaw, '#6366f1')}
        ${badge('Unique', summary.total_events, '#3b82f6')}
        ${badge('Passed', summary.passed, '#22c55e')}
        ${badge('Failed', summary.failed, '#ef4444')}
        ${badge('Warnings', summary.warnings, '#f59e0b')}
      </div>
    </div>

    <!-- Event Cards -->
    <h2 style="font-size:20px;margin:0 0 16px;color:#111827">Event Validations</h2>
    ${cards}

    <!-- Raw Event Log -->
    <h2 style="font-size:20px;margin:32px 0 16px;color:#111827">Raw Event Log (${rawEvents.length} events)</h2>
    <div style="background:#fff;border-radius:12px;overflow:auto;box-shadow:0 1px 3px rgba(0,0,0,0.06)">
      <table style="width:100%;border-collapse:collapse;min-width:700px">
        <thead>
          <tr style="background:#f9fafb;border-bottom:2px solid #e5e7eb">
            <th style="padding:10px 12px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px">#</th>
            <th style="padding:10px 12px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px">Event Name</th>
            <th style="padding:10px 12px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px">Measurement ID</th>
            <th style="padding:10px 12px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px">Page</th>
            <th style="padding:10px 12px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px">Time</th>
          </tr>
        </thead>
        <tbody>
          ${rawTableRows}
        </tbody>
      </table>
    </div>

    <div style="margin-top:32px;text-align:center;font-size:12px;color:#9ca3af">
      Generated by QA Automation Tool &bull; Claude-powered validation
    </div>
  </div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Main export: generate and optionally open
// ---------------------------------------------------------------------------

function generate(options) {
  const { open = false } = options || {};

  if (!fs.existsSync(REPORT_PATH)) {
    throw new Error(`event-report.json not found at ${REPORT_PATH}`);
  }
  if (!fs.existsSync(RAW_PATH)) {
    throw new Error(`raw-events.json not found at ${RAW_PATH}`);
  }

  const report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf-8'));
  const rawEvents = JSON.parse(fs.readFileSync(RAW_PATH, 'utf-8'));

  const html = generateHTML(report, rawEvents);

  const outputDir = path.dirname(HTML_PATH);
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(HTML_PATH, html, 'utf-8');

  console.log(`HTML report saved → outputs/report.html`);

  if (open) {
    exec(`start "" "${HTML_PATH}"`);
    console.log('Opening report in browser...');
  }

  return HTML_PATH;
}

// ---------------------------------------------------------------------------
// Run directly: node src/generateReport.js
// ---------------------------------------------------------------------------

if (require.main === module) {
  try {
    generate({ open: true });
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
}

module.exports = { generate };
