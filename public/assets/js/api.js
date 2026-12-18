import { getToken, clearSession } from "./session.js";

export class ApiError extends Error {
    constructor(message, status, code) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.code = code;
    }
}

/**
 * Single fetch wrapper for the whole frontend.
 * Adds the Bearer token (when signed in) and turns the standard
 * { error: { code, message } } body into a thrown ApiError.
 */
export async function apiRequest(path, { method = "GET", body = null, auth = true, headers = {} } = {}) {
    const options = { method, headers: { ...headers } };

    if (auth && getToken()) {
        options.headers.Authorization = `Bearer ${getToken()}`;
    }
    if (body !== null) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
    }

    const response = await fetch(path, options);
    const text = await response.text();

    let data = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = { message: text };
    }

    if (!response.ok) {
        const message =
            (data && data.error && data.error.message) ||
            (data && data.message) ||
            `Request failed (${response.status})`;
        const code = data && data.error ? data.error.code : undefined;

        // An account blocked while signed in loses its session at once and
        // lands on the login page, which explains it and points at support.
        if (code === "ACCOUNT_BLOCKED" && !window.location.pathname.endsWith("/login.html")) {
            clearSession();
            window.location.replace("/login.html?blocked=1");
        }

        throw new ApiError(message, response.status, code);
    }

    return data;
}
