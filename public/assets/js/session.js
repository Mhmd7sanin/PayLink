const TOKEN_KEY = "paylink_token";
const ACCOUNT_KEY = "paylink_account";

export function getToken() {
    return localStorage.getItem(TOKEN_KEY) || "";
}

export function getAccount() {
    try {
        return JSON.parse(localStorage.getItem(ACCOUNT_KEY) || "null");
    } catch {
        return null;
    }
}

export function isSignedIn() {
    return Boolean(getToken() && getAccount());
}

export function isSupportOrAdmin() {
    const account = getAccount();
    return Boolean(account && ["ADMIN", "SUPPORT_EMPLOYEE"].includes(account.role));
}

export function setSession({ token, account }) {
    if (token) {
        localStorage.setItem(TOKEN_KEY, token);
    } else {
        localStorage.removeItem(TOKEN_KEY);
    }

    if (account) {
        localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account));
    } else {
        localStorage.removeItem(ACCOUNT_KEY);
    }
}

export function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ACCOUNT_KEY);
}
