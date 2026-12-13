/**
 * The authorization server's HTML pages. Strictly static markup: no inline script and no inline style
 * (the CSP forbids both), one same-origin stylesheet, and every dynamic value escaped.
 */

export const STYLESHEET_PATH = "/oauth/ui.css";

export const STYLESHEET = `*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f4f5f7;color:#16181d}
main{max-width:30rem;margin:3rem auto;padding:1.75rem;background:#fff;border:1px solid #d9dce3;border-radius:.75rem}
h1{font-size:1.35rem;margin:0 0 1rem}
dl{margin:1rem 0;display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem}
dt{color:#5a6070}
dd{margin:0;overflow-wrap:anywhere}
label{display:block;margin:1rem 0 .25rem;font-weight:600}
select,input[type=password]{width:100%;padding:.55rem .6rem;font:inherit;border:1px solid #9aa1b1;border-radius:.4rem;background:#fff}
.actions{display:flex;gap:.75rem;margin-top:1.5rem}
button{font:inherit;padding:.6rem 1.1rem;border-radius:.4rem;border:1px solid #9aa1b1;background:#fff;cursor:pointer}
button.primary{background:#1d4ed8;border-color:#1d4ed8;color:#fff}
.notice{margin:1rem 0;padding:.7rem .9rem;border-radius:.4rem;background:#fff7e0;border:1px solid #e5c76b}
.error{margin:1rem 0;padding:.7rem .9rem;border-radius:.4rem;background:#fdecec;border:1px solid #e08a8a}
code{font-family:ui-monospace,monospace;font-size:.9em}
`;

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/** Headers every HTML page carries. `formActions` are extra exact origins a form may submit or redirect to. */
export function pageHeaders(formActions: readonly string[] = []): Record<string, string> {
  const formAction = formActions.length === 0 ? "'none'" : `'self' ${formActions.join(" ")}`;
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; style-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} - ManyForge</title>
<link rel="stylesheet" href="${STYLESHEET_PATH}">
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

export function errorPage(title: string, message: string): string {
  return layout(title, `<h1>${escapeHtml(title)}</h1>\n<p>${escapeHtml(message)}</p>`);
}

export type ConsentView = {
  readonly clientName: string;
  readonly redirectHost: string;
  readonly resource: string;
  readonly firstApproval: boolean;
  readonly requestId: string;
  readonly csrf: string;
  readonly selectedScope?: string | undefined;
  readonly error?: string | undefined;
};

export function consentPage(view: ConsentView): string {
  // The page never lists projects: nothing about them is shown before the operator password is checked.
  // One project is chosen by typing its id, which the server looks up only after the password is right.
  const options = [
    `<option value=""${view.selectedScope === undefined || view.selectedScope === "" ? " selected" : ""} disabled>Choose how much access to give</option>`,
    `<option value="admin"${view.selectedScope === "admin" ? " selected" : ""}>Everything: all projects, and creating new ones</option>`,
    `<option value="project"${view.selectedScope === "project" ? " selected" : ""}>Only one project (enter its id below)</option>`,
  ].join("\n");
  const notice = view.firstApproval
    ? `<p class="notice">This application registered itself and has never been approved here. Only continue if you started this from it.</p>\n`
    : "";
  const error = view.error === undefined ? "" : `<p class="error" role="alert">${escapeHtml(view.error)}</p>\n`;
  return layout(
    "Authorize access",
    `<h1>Authorize access</h1>
<p><strong>${escapeHtml(view.clientName)}</strong> wants to manage ManyForge projects on your behalf.</p>
<dl>
<dt>Returns to</dt><dd>${escapeHtml(view.redirectHost)}</dd>
<dt>Resource</dt><dd><code>${escapeHtml(view.resource)}</code></dd>
</dl>
${notice}${error}<form method="post" action="/oauth/authorize" autocomplete="off">
<input type="hidden" name="rid" value="${escapeHtml(view.requestId)}">
<input type="hidden" name="csrf" value="${escapeHtml(view.csrf)}">
<label for="scope">Access to grant</label>
<select id="scope" name="scope" required>
${options}
</select>
<label for="project_id">Project id (only for "one project")</label>
<input id="project_id" name="project_id" type="text" autocomplete="off" spellcheck="false" maxlength="64" placeholder="prj_...">
<label for="password">Operator password</label>
<input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required>
<div class="actions">
<button class="primary" type="submit" name="decision" value="allow">Authorize</button>
<button type="submit" name="decision" value="deny" formnovalidate>Deny</button>
</div>
</form>`,
  );
}
