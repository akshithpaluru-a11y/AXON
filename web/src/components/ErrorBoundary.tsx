// Contains render failures to one region and shows the error instead of a blank screen.
import { Component, type ReactNode } from 'react';

export class ErrorBoundary extends Component<{ children: ReactNode; label?: string }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) { return { err }; }
  componentDidCatch(err: Error) { console.error(`[AXON ${this.props.label ?? 'ui'}]`, err); }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div className="empty" style={{ textAlign: 'left' }}>
        <div className="dn">UI error in {this.props.label ?? 'component'}: {this.state.err.message}</div>
        <pre style={{ fontSize: 10, color: 'var(--tx3)', whiteSpace: 'pre-wrap' }}>{this.state.err.stack?.split('\n').slice(0, 6).join('\n')}</pre>
        <button onClick={() => this.setState({ err: null })}>retry</button>
      </div>
    );
  }
}
