import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.js";
import { createClient } from "./client.js";
import { ForgotPasswordPage } from "./ForgotPasswordPage.js";
import { ResetPasswordPage } from "./ResetPasswordPage.js";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) throw new Error("The page is missing its root element.");

const client = createClient({
  authBaseUrl: import.meta.env.VITE_AUTH_BASE_URL,
  apiBaseUrl: import.meta.env.VITE_API_BASE_URL,
});

function page() {
  if (window.location.pathname === "/forgot-password") return <ForgotPasswordPage client={client} />;
  if (window.location.pathname === "/reset-password") {
    const query = new URLSearchParams(window.location.search);
    const token = query.has("error") ? undefined : (query.get("token") ?? undefined);
    // The token is a credential: take it out of the address bar and history at once.
    window.history.replaceState(null, "", "/reset-password");
    return <ResetPasswordPage client={client} token={token} />;
  }
  return <App client={client} />;
}

createRoot(root).render(<StrictMode>{page()}</StrictMode>);
