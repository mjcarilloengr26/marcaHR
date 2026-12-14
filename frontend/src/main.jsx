import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App.jsx";
import { AuthProvider } from "./context/AuthContext.jsx";
import { ThemeProvider } from "./context/ThemeContext.jsx";
import { AppSettingsProvider } from "./context/AppSettingsContext.jsx";
import ErrorBoundary from "./components/ErrorBoundary.jsx";
import "./index.css";
import { applyTextSize, readTextSize } from "./components/TextSizePicker";

// Which build this page is actually running. Read it from the console, or as
// window.__BUILD__ — the quickest way to tell a code problem from a stale tab.
window.__BUILD__ = { id: __BUILD_ID__, built: __BUILD_TIME__ };
console.log(`%cMARCA build ${__BUILD_ID__}%c  ${__BUILD_TIME__}`, "font-weight:bold", "color:#888");

// Text size before the first paint, so the page does not jump when it applies.
applyTextSize(readTextSize());

// After a deploy, a tab opened earlier still asks for the old build's page
// files, which no longer exist, and the page goes blank. Reload once to pick
// up the new build (the time guard stops a reload loop if it is not that).
window.addEventListener("vite:preloadError", (event) => {
  const last = Number(sessionStorage.getItem("hr_app_reloaded_at") || 0);
  if (Date.now() - last < 60000) return;
  event.preventDefault();
  sessionStorage.setItem("hr_app_reloaded_at", String(Date.now()));
  window.location.reload();
});

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <BrowserRouter>
      <ThemeProvider>
        <AppSettingsProvider>
          <AuthProvider>
            <ErrorBoundary label="This page">
              <App />
            </ErrorBoundary>
          </AuthProvider>
        </AppSettingsProvider>
      </ThemeProvider>
    </BrowserRouter>
  </React.StrictMode>
);
