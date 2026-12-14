import { Component } from "react";

// Keeps one card's crash inside that card. Without it, an error while
// rendering any part of a page unmounts the whole app and the page goes
// blank. `label` names what failed; "Try again" re-renders it (after a
// deploy, a reload is usually what fixes it, so that is offered too).
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error(`${this.props.label || "Section"} failed:`, error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="card">
        <div className="error-banner" style={{ margin: 0 }}>
          {this.props.label || "This section"} could not be shown. The rest of the page still works.
          <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => window.location.reload()}>
              Reload the page
            </button>
          </div>
        </div>
      </div>
    );
  }
}
