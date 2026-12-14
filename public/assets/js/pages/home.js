import { $ } from "../ui.js";
import { initHeader } from "../header.js";
import { isSignedIn, getAccount } from "../session.js";

// The landing page is for guests only. Registered users landing on /
// go straight to their role's working home instead.
if (isSignedIn()) {
    const role = getAccount()?.role;
    window.location.replace(role === "SUPPORT_EMPLOYEE" || role === "ADMIN" ? "/admin.html" : "/wallet.html");
} else if (initHeader("home")) {
    $("homeBillers").innerHTML = `
        <span class="chip"><b>ELECTROCO</b> Electricity</span>
        <span class="chip"><b>AQUACO</b> Water</span>
        <span class="chip"><b>TOPUPNET</b> Mobile top-up</span>`;
}
