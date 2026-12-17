import { apiRequest } from "../api.js";
import { $, escapeHtml, setError } from "../ui.js";
import { initHeader } from "../header.js";
import { getAccount, getToken, setSession } from "../session.js";

function renderTransactions(transactions) {
    const box = $("transactionsList");
    if (!transactions || transactions.length === 0) {
        box.innerHTML = `<p class="muted">No transactions yet. Top up your wallet to see ledger entries here.</p>`;
        return;
    }

    box.innerHTML = transactions
        .map((entry) => {
            const positive = !String(entry.amountEGP).startsWith("-");
            return `<div class="list-row">
                <div><strong>${escapeHtml(entry.entryType)}</strong>
                <small>${escapeHtml(new Date(entry.createdAt).toLocaleString())}${entry.paymentId ? ` · payment ${escapeHtml(entry.paymentId)}` : ""}</small></div>
                <span class="${positive ? "amount-pos" : "amount-neg"}">${escapeHtml(entry.amountEGP)} EGP</span>
            </div>`;
        })
        .join("");
}

async function loadWallet() {
    try {
        const [balance, transactions] = await Promise.all([
            apiRequest("/wallets/me/balance"),
            apiRequest("/wallets/me/transactions?limit=50")
        ]);
        $("availableBalance").textContent = `${balance.availableEGP} EGP`;
        $("heldBalance").textContent = `${balance.heldEGP} EGP`;
        renderTransactions(transactions);
    } catch (error) {
        $("transactionsList").innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

async function handleTopUp(event) {
    event.preventDefault();
    setError($("topUpError"), "");
    $("topUpSuccess").textContent = "";
    try {
        await apiRequest("/wallets/me/topups", {
            method: "POST",
            body: { amountEGP: $("topUpAmount").value.trim(), method: "CARD" }
        });
        $("topUpSuccess").textContent = "Top-up completed.";
        $("topUpAmount").value = "";
        await loadWallet();
    } catch (error) {
        setError($("topUpError"), error.message);
    }
}

async function handleAgentTopUp(event) {
    event.preventDefault();
    setError($("agentTopUpError"), "");
    $("agentTopUpSuccess").textContent = "";
    try {
        const customerId = $("agentCustomerId").value.trim();
        await apiRequest(`/wallets/${encodeURIComponent(customerId)}/topups`, {
            method: "POST",
            body: { amountEGP: $("agentTopUpAmount").value.trim(), method: "AGENT_CASH" }
        });
        $("agentTopUpSuccess").textContent = "Customer credited.";
        await loadWallet();
    } catch (error) {
        setError($("agentTopUpError"), error.message);
    }
}

// Upgrades a BASIC customer to VERIFIED via the accounts API.
async function handleVerify() {
    $("verifyError").textContent = "";
    $("verifySuccess").textContent = "";
    try {
        const updated = await apiRequest("/accounts/me/verify", { method: "POST", body: {} });
        setSession({ token: getToken(), account: updated });
        $("verifyPanel").hidden = true;
        $("verifySuccess").textContent = "Account verified — daily limit is now 30,000 EGP.";
        await loadWallet();
    } catch (error) {
        $("verifyError").textContent = error.message;
    }
}

if (initHeader("wallet")) {
    // Role-shaped wallet: customers top up by card; agents see their
    // commission wallet and the cash-credit form instead.
    const role = getAccount()?.role;
    const walletForms = $("walletForms");
    if (role === "AGENT") {
        $("walletTitle").textContent = "Agent wallet";
        $("walletSubtitle").textContent = "Commissions from customer payments land here. Use the cash form to credit customers.";
        $("topUpForm").hidden = true;
    } else {
        $("agentTopUpForm").hidden = true;
        walletForms.classList.remove("two"); // one visible form: full width, no empty column
    }

    if (role === "CUSTOMER" && getAccount()?.verificationLevel === "BASIC") {
        $("verifyPanel").hidden = false;
        $("verifyButton").addEventListener("click", handleVerify);
    }

    $("refreshWallet").addEventListener("click", loadWallet);
    $("topUpForm").addEventListener("submit", handleTopUp);
    $("agentTopUpForm").addEventListener("submit", handleAgentTopUp);
    loadWallet();
}
