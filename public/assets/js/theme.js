const THEME_KEY = "paylink_theme";

export function getStoredTheme() {
    try {
        const stored = localStorage.getItem(THEME_KEY);
        if (stored === "dark" || stored === "light") return stored;
    } catch {
        // Storage may be unavailable (private mode); fall through to the OS preference.
    }
    return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
}

export function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
    try {
        localStorage.setItem(THEME_KEY, document.documentElement.dataset.theme);
    } catch {
        // Storage may be unavailable (private mode); theme still applies for this page.
    }
}

export function initThemeToggle(toggleButton) {
    if (!toggleButton) return;

    applyTheme(getStoredTheme());

    toggleButton.addEventListener("click", () => {
        const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
        applyTheme(next);
    });
}
