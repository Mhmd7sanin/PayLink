import { apiRequest } from "../api.js";
import { $, escapeHtml, setError, statusChip } from "../ui.js";
import { initHeader } from "../header.js";
import { getAccount } from "../session.js";

const state = { inquiry: null, idempotencyKey: null, pollTimer: null };

function newIdempotencyKey() {
    state.idempotencyKey =
        globalThis.crypto && typeof globalThis.crypto.randomUUID === "function"
            ? globalThis.crypto.randomUUID()
            : `pay-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return state.idempotencyKey;
}

async function loadBillers() {
    const box = $("billersList");
    try {
        const billers = await apiRequest("/billers");
        box.innerHTML = billers.length
            ? billers.map((b) => `<span class="chip"><b>${escapeHtml(b.billerCode)}</b> ${escapeHtml(b.name)}</span>`).join("")
            : `<span class="muted">No active billers yet.</span>`;
    } catch (error) {
        box.innerHTML = `<span class="muted">Billers unavailable (${escapeHtml(error.message)}). You can still paste a known Service ID below.</span>`;
    }
}

function collectInquiryInput() {
    const input = {};
    const meter = $("inputMeter").value.trim();
    const phone = $("inputPhone").value.trim();
    const account = $("inputAccount").value.trim();
    if (meter) input.meter_number = meter;
    if (phone) input.phone_number = phone;
    if (account) input.account_number = account;
    return input;
}

function hidePaymentResult() {
    $("paymentResult").classList.add("hidden");
    $("paymentResult").innerHTML = "";
}

function showPaymentResult(payment) {
    const box = $("paymentResult");
    const status = String(payment.status || "").toUpperCase();
    box.className = `result ${status === "COMPLETED" ? "success" : status === "UNKNOWN" ? "pending" : "failure"}`;
    box.innerHTML = `
        <strong>Payment ${escapeHtml(payment.paymentReference || "")}</strong> ${statusChip(payment.status)}<br>
        Bill ${escapeHtml(payment.billAmountEGP)} EGP · Fee ${escapeHtml(payment.serviceFeeEGP)} EGP · Total ${escapeHtml(payment.totalAmountEGP)} EGP
        ${payment.failureReason ? `<br>Reason: ${escapeHtml(payment.failureReason)}` : ""}
        ${status === "UNKNOWN" ? `<br>Your payment is being processed. Money stays held while we confirm with the biller.` : ""}`;
    box.classList.remove("hidden");
}

function stopPolling() {
    if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
    }
}

function startPolling(paymentReference) {
    stopPolling();
    let tries = 0;
    state.pollTimer = setInterval(async () => {
        tries += 1;
        try {
            const payment = await apiRequest(`/payments/${encodeURIComponent(paymentReference)}`);
            showPaymentResult(payment);
            if (!["UNKNOWN", "INITIATED", "FUNDS_HELD", "SENT_TO_BILLER"].includes(String(payment.status).toUpperCase()) || tries >= 20) {
                stopPolling();
            }
        } catch {
            if (tries >= 20) stopPolling();
        }
    }, 1500);
}

async function handleInquiry(event) {
    event.preventDefault();
    setError($("inquiryError"), "");
    try {
        const amountEGP = $("inquiryAmount").value.trim();
        const account = getAccount();
        const customerAccountId =
            account?.role === "AGENT" ? $("payCustomerAccountId").value.trim() : null;

        if (account?.role === "AGENT" && !customerAccountId) {
            setError($("inquiryError"), "Enter the customer's account ID first — agents pay on behalf of a customer.");
            return;
        }

        const result = await apiRequest("/inquiries", {
            method: "POST",
            body: {
                serviceId: $("serviceId").value.trim(),
                ...(amountEGP ? { amountEGP } : {}),
                ...(customerAccountId ? { customerAccountId } : {}),
                input: collectInquiryInput()
            }
        });
        state.inquiry = result;
        newIdempotencyKey();
        $("quoteBill").textContent = `${result.billAmountEGP} EGP`;
        $("quoteFee").textContent = `${result.serviceFeeEGP} EGP`;
        $("quoteTotal").textContent = `${result.totalAmountEGP} EGP`;
        $("quotePanel").classList.remove("hidden");
        hidePaymentResult();
    } catch (error) {
        setError($("inquiryError"), error.message);
    }
}

async function handlePay() {
    if (!state.inquiry) return;
    stopPolling();
    const button = $("payButton");
    button.disabled = true;
    try {
        const payment = await apiRequest("/payments", {
            method: "POST",
            headers: { "Idempotency-Key": state.idempotencyKey },
            body: {
                inquiryId: state.inquiry.inquiryId,
                ...(getAccount()?.role === "AGENT" ? { agentAccountId: getAccount().accountId } : {})
            }
        });
        showPaymentResult(payment);
        if (String(payment.status).toUpperCase() === "UNKNOWN") {
            startPolling(payment.paymentReference);
        }
    } catch (error) {
        const box = $("paymentResult");
        box.className = "result failure";
        box.innerHTML = `<strong>Payment was not completed.</strong><br>${escapeHtml(error.message)}<br><span class="muted">You can retry with the same attempt — the same idempotency key prevents a double charge.</span>`;
        box.classList.remove("hidden");
    } finally {
        button.disabled = false;
    }
}

function handleNewAttempt() {
    stopPolling();
    state.inquiry = null;
    newIdempotencyKey();
    $("quotePanel").classList.add("hidden");
    hidePaymentResult();
}

if (initHeader("pay")) {
    if (getAccount()?.role === "AGENT") {
        $("agentCustomerPanel").hidden = false;
    }
    newIdempotencyKey();
    $("inquiryForm").addEventListener("submit", handleInquiry);
    $("payButton").addEventListener("click", handlePay);
    $("newPaymentButton").addEventListener("click", handleNewAttempt);
    loadBillers();
}
