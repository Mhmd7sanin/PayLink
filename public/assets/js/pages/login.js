import { apiRequest } from "../api.js";
import { $, setError } from "../ui.js";
import { setSession, isSignedIn } from "../session.js";
import { initHeader } from "../header.js";

// Blocked accounts get a dialog pointing at customer support (same for
// customers, agents and support); everything else stays inline.
function showBlockedDialog(message) {
    $("accountBlockedText").textContent =
        message || "This account is blocked. Contact customer support to resolve it.";
    const dialog = $("accountBlockedDialog");
    if (dialog && typeof dialog.showModal === "function") {
        dialog.showModal();
    } else {
        window.alert($("accountBlockedText").textContent);
    }
}

async function handleLogin(event) {
    event.preventDefault();
    setError($("loginError"), "");
    try {
        const result = await apiRequest("/auth/login", {
            method: "POST",
            auth: false,
            body: { phone: $("loginPhone").value.trim(), password: $("loginPassword").value }
        });
        setSession({ token: result.accessToken, account: result.account });
        window.location.replace("/wallet.html");
    } catch (error) {
        if (error.code === "ACCOUNT_BLOCKED") {
            showBlockedDialog(error.message);
        } else {
            setError($("loginError"), error.message);
        }
    }
}

if (isSignedIn()) {
    window.location.replace("/wallet.html");
} else if (initHeader("login")) {
    $("loginForm").addEventListener("submit", handleLogin);

    // Arriving after being blocked mid-session (api.js clears the session
    // and redirects here with ?blocked=1).
    if (new URLSearchParams(window.location.search).get("blocked")) {
        showBlockedDialog();
    }
}
