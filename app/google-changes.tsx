import type { GoogleChange } from "../lib/google-approval-card";

export function GoogleChanges({ changes }: { changes: GoogleChange[] }) {
  return (
    <ol className="google-changes" aria-label="Google preview" tabIndex={0}>
      {changes.map(({ title, detail, content, rows }, index) => (
        <li key={index}>
          <strong>{title}</strong>
          {detail && <small>{detail}</small>}
          {typeof content === "string" && <p>{content}</p>}
          {rows && (
            <div className="google-cells" tabIndex={0} role="region" aria-label="Spreadsheet preview">
              <table>
                <tbody>
                  {rows.map((row, i) => (
                    <tr key={i}>
                      {row.map((cell, j) => (
                        <td key={j}>{cell}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}
