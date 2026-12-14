const THEME_KEY = "paylink_theme";

export function getStoredTheme() {
    try {
        return localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
    } catch {
        return "light";
    }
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
