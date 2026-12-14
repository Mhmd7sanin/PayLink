import { apiRequest } from "../api.js";
import { $, setError } from "../ui.js";
import { setSession, isSignedIn } from "../session.js";
import { initHeader } from "../header.js";

async function handleRegister(event) {
    event.preventDefault();
    setError($("registerError"), "");
    try {
        const result = await apiRequest("/auth/register", {
            method: "POST",
            auth: false,
            body: {
                fullName: $("registerName").value.trim(),
                phone: $("registerPhone").value.trim(),
                password: $("registerPassword").value,
                role: $("registerRole").value
            }
        });
        setSession({ token: result.accessToken, account: result.account });
        window.location.replace("/wallet.html");
    } catch (error) {
        setError($("registerError"), error.message);
    }
}

if (isSignedIn()) {
    window.location.replace("/wallet.html");
} else if (initHeader("register")) {
    $("registerForm").addEventListener("submit", handleRegister);
}
