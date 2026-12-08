import React from "react";
import { createRoot } from "react-dom/client";
import "@plexus/ui/styles";
import { App } from "./App.js";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
