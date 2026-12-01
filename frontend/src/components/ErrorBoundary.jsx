import { Component } from "react";
import { createLogger } from "../logger.js";

const log = createLogger("app");

// If part of the page crashes while drawing, log it and show a message instead of a blank screen.
export default class ErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    log.error(`the page crashed while drawing: ${error?.message}`, { where: firstComponent(info?.componentStack) }, error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="crash">
        <h2>Something went wrong</h2>
        <p>The problem has been written to the log. Reloading usually fixes it.</p>
        <button type="button" onClick={() => window.location.reload()}>
          Reload the page
        </button>
      </div>
    );
  }
}

function firstComponent(stack) {
  const match = String(stack || "").match(/at (\w+)/);
  return match ? match[1] : undefined;
}
