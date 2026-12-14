import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./SettingsPage.css";
import "./HostSettings.css";
import "./OwnershipPanel.css";
import "./Timeline.css";
import "./Workspace.css";
import "./SidebarNavigation.css";
import "./Composer.css";
import "./Interactions.css";
import "./InteractionAttention.css";
import "highlight.js/styles/github-dark-dimmed.css";
import "./message-readability.css";
import "./share.css";
import "./ShareDialog.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
