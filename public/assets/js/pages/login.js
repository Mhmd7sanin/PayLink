import { apiRequest } from "../api.js";
import { $, setError } from "../ui.js";
import { setSession, isSignedIn } from "../session.js";
import { initHeader } from "../header.js";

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
        setError($("loginError"), error.message);
    }
}

if (isSignedIn()) {
    window.location.replace("/wallet.html");
} else if (initHeader("login")) {
    $("loginForm").addEventListener("submit", handleLogin);
}
