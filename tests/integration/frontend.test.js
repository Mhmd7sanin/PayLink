const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { createApp } = require("../../src/app");

const app = createApp();

test("home page is served at / with calls to action and its own script", async () => {
    const response = await request(app).get("/").expect(200);

    assert.match(response.headers["content-type"], /text\/html/);
    assert.match(response.text, /Bills paid from one wallet, without the queue\./);
    assert.match(response.text, /preview-card/);
    assert.match(response.text, /id="homeSignedOut"/);
    assert.match(response.text, /id="homeBillers"/);
    assert.match(response.text, /assets\/js\/pages\/home\.js/);
    assert.match(response.text, /assets\/img\/logo\.svg/);
    assert.match(response.text, /id="siteHeader"/);

    // The landing page is guest-only: signed-in users are redirected away.
    const homeJs = await request(app).get("/assets/js/pages/home.js").expect(200);
    assert.match(homeJs.text, /isSignedIn\(\)/);
    assert.match(homeJs.text, /SUPPORT_EMPLOYEE/);
    assert.match(homeJs.text, /"\/admin\.html"/);
    assert.match(homeJs.text, /"\/wallet\.html"/);
});

test("login and register are separate pages", async () => {
    const login = await request(app).get("/login.html").expect(200);
    assert.match(login.text, /id="loginForm"/);
    assert.match(login.text, /id="loginPhone"/);
    assert.match(login.text, /href="\/register\.html"/);
    assert.match(login.text, /assets\/js\/pages\/login\.js/);

    const register = await request(app).get("/register.html").expect(200);
    assert.match(register.text, /id="registerForm"/);
    assert.match(register.text, /id="registerRole"/);
    assert.match(register.text, /href="\/login\.html"/);
    assert.match(register.text, /assets\/js\/pages\/register\.js/);

    // Legacy combined auth page now just redirects to the login page.
    const legacy = await request(app).get("/auth.html").expect(200);
    assert.match(legacy.text, /\/login\.html/);
});

test("every app page is served with the shared header placeholder and its own script", async () => {
    const pages = [
        ["/wallet.html", "availableBalance", "transactionsList", "verifyButton", "wallet.js"],
        ["/pay.html", "quotePanel", "paymentResult", "pay.js"],
        ["/history.html", "paymentTimeline", "history.js"],
        // Notifications/investigation left the console: they live in the
        // customer panel and the payment dossier now.
        ["/admin.html", "systemStatus", "batchesList", "admin.js"]
    ];

    for (const [path, ...ids] of pages) {
        const response = await request(app).get(path).expect(200);
        assert.match(response.headers["content-type"], /text\/html/, path);
        assert.match(response.text, /id="siteHeader"/, `${path} has header placeholder`);
        for (const id of ids) {
            if (id.endsWith(".js")) {
                assert.match(response.text, new RegExp(`pages/${id}`), `${path} loads ${id}`);
            } else {
                assert.match(response.text, new RegExp(`id="${id}"`), `${path} has #${id}`);
            }
        }
    }
});

test("shared header component renders logo, nav and auth actions", async () => {
    const header = await request(app).get("/assets/js/header.js").expect(200);

    assert.match(header.text, /assets\/img\/logo\.svg/);
    assert.match(header.text, /\/index\.html/);
    assert.match(header.text, /\/wallet\.html/);
    assert.match(header.text, /\/pay\.html/);
    assert.match(header.text, /\/history\.html/);
    assert.match(header.text, /\/admin\.html/);
    assert.match(header.text, /\/login\.html/);
    assert.match(header.text, /\/register\.html/);
    assert.doesNotMatch(header.text, /globalSearchForm/);
    assert.match(header.text, /themeToggle/);
    assert.match(header.text, /PAGE_ROLES/);
    assert.match(header.text, /Agent Wallet/);
    assert.match(header.text, /Pay for Customer/);
    // Investigations now start from the Admin Console's customer panel.
    assert.match(header.text, /Admin Console/);
    assert.match(header.text, /class="avatar"/);
    assert.match(header.text, /notification-dot/);
});

test("split CSS and JS assets are served", async () => {
    for (const asset of ["/assets/css/base.css", "/assets/css/layout.css", "/assets/css/components.css", "/assets/css/pages.css"]) {
        const css = await request(app).get(asset).expect(200);
        assert.match(css.headers["content-type"], /text\/css/, asset);
    }

    const timelineCss = await request(app).get("/assets/css/components.css").expect(200);
    assert.match(timelineCss.text, /timeline-step/);

    for (const asset of [
        "/assets/js/session.js",
        "/assets/js/api.js",
        "/assets/js/ui.js",
        "/assets/js/header.js",
        "/assets/js/theme.js",
        "/assets/js/pages/home.js",
        "/assets/js/pages/login.js",
        "/assets/js/pages/register.js",
        "/assets/js/pages/wallet.js",
        "/assets/js/pages/pay.js",
        "/assets/js/pages/history.js",
        "/assets/js/pages/admin.js"
    ]) {
        const js = await request(app).get(asset).expect(200);
        assert.ok(js.text.length > 0, asset);
    }

    const payJs = await request(app).get("/assets/js/pages/pay.js").expect(200);
    assert.match(payJs.text, /Idempotency-Key/);
});

test("logo and favicon are served as SVG", async () => {
    const logo = await request(app).get("/assets/img/logo.svg").buffer(true).expect(200);
    assert.match(logo.headers["content-type"], /image\/svg/);
    assert.match(logo.body.toString(), /<svg/);

    await request(app).get("/assets/img/favicon.svg").expect(200);
});

test("health and API docs still respond", async () => {
    const health = await request(app).get("/health").expect(200);
    assert.equal(health.body.status, "ok");

    await request(app).get("/api-docs/").expect(200);
});

test("unknown paths return the standard error shape", async () => {
    const response = await request(app).get("/no-such-page").expect(404);

    assert.equal(response.body.error.code, "NOT_FOUND");
});
