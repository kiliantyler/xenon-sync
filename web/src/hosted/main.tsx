import React from "react";
import ReactDOM from "react-dom/client";
import HostedApp from "./App";
import "@/i18n";
import "@/index.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HostedApp />
  </React.StrictMode>,
);
