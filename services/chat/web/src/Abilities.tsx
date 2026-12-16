import type { Change, Settings } from "../../src/config";

/** The catalog's abilities for one bot: each installed or offered, and what it waits for when it cannot install yet. */
export function Abilities({ info, offline, busy, apply }: { info: Settings; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean> }) {
  const abilities = info.abilities ?? [];
  if (abilities.length === 0) return null;
  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>Abilities</h3>
      </div>
      <ul className="library-list">
        {abilities.map((a) => (
          <li key={a.id} className="library-row">
            <span className="library-text">
              <span className="library-name">{a.name}</span>
              <span className="library-detail">{a.blocked ?? a.summary}</span>
            </span>
            {a.installed === null ? (
              <button
                className="quiet small-link"
                disabled={offline || busy || a.blocked !== null}
                onClick={() => void apply({ op: "put", item: { kind: "ability", key: a.id, body: { version: a.latest } } })}
              >
                Install
              </button>
            ) : (
              <button className="quiet small-link" disabled={offline || busy} onClick={() => void apply({ op: "remove", kind: "ability", key: a.id })}>
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
