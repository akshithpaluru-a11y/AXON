// Keyboard reference overlay (press ? anywhere outside a text field). Lists only shortcuts the shell really handles.
import { AxonMark } from './Brand';

const K = ({ k }: { k: string }) => <kbd className="sc-k">{k}</kbd>;
const GROUPS: { t: string; rows: [string[], string][] }[] = [
  { t: 'Navigate', rows: [[['/'], 'Command line: a page, a coin, or both (FLOW ETH)'], [['⌘', 'K'], 'Search every page and coin'], [['Alt', '1–9'], 'Jump to the first nine pages'], [['?'], 'This sheet'], [['Esc'], 'Close / clear']] },
  { t: 'Command line', rows: [[['↑', '↓'], 'Pick a suggestion'], [['Tab'], 'Complete it'], [['Enter'], 'Go'], [['INTRO'], 'Replay the opening sequence']] },
  { t: 'Layout', rows: [[['Alt', '['], 'Show / hide the watchlist'], [['Alt', ']'], 'Show / hide intelligence'], [['Alt', '\\'], 'Show / hide the execution panel'], [['drag'], 'Resize any panel edge (remembered)']] },
  { t: 'Data', rows: [[['click'], 'Select a coin everywhere'], [['dbl-click'], 'Open a row on CHART'], [['hover'], 'Pause the ticker tape']] },
];

export function Shortcuts({ onClose }: { onClose: () => void }) {
  return (
    <div className="sc-back" onMouseDown={onClose}>
      <div className="sc" onMouseDown={(e) => e.stopPropagation()}>
        <div className="sc-h"><AxonMark size={14} /><span>KEYBOARD</span><span className="sc-x" onClick={onClose}>ESC</span></div>
        <div className="sc-grid">
          {GROUPS.map((g) => (
            <div key={g.t}>
              <div className="sc-t">{g.t}</div>
              {g.rows.map(([keys, d]) => (
                <div key={d} className="sc-row"><span className="sc-keys">{keys.map((k) => <K key={k} k={k} />)}</span><span>{d}</span></div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
