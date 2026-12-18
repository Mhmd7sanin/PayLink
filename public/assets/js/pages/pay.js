import { apiRequest } from "../api.js";
import { $, escapeHtml, setError, statusChip, loadPaymentTrace } from "../ui.js";
import { initHeader } from "../header.js";
import { getAccount } from "../session.js";

const state = {
    servicesById: new Map(),
    selectedServiceId: null,
    inquiry: null,
    idempotencyKey: null,
    pollTimer: null,
    // Agent flow: the customer resolved from a phone number, never typed
    // as a UUID. Cleared whenever the phone input changes.
    customer: null
};

// One-click demo values per biller + field key (mock fixtures), shown as
// quick-fill chips. ElectroCo/AquaCo meters differ, so they are keyed by
// biller code — never shared across billers.
const DEMO_VALUES = {
    ELECTROCO: {
        meter_number: [
            { value: "123456789", label: "123456789 · 350.00 EGP" },
            { value: "987654321", label: "987654321 · 125.50 EGP" },
            { value: "555000111", label: "555000111 · 75.25 EGP" }
        ]
    },
    AQUACO: {
        meter_number: [
            { value: "M-1001", label: "M-1001 · 350.00 EGP" },
            { value: "M-2002", label: "M-2002 · 125.75 EGP" },
            { value: "M-FLOAT", label: "M-FLOAT · 0.30 EGP" }
        ]
    },
    TOPUPNET: {
        phone_number: [{ value: "01000000001", label: "01000000001" }]
    }
};

// Step tracker (choose -> check -> confirm -> done): everything before the
// active step is done, the active one is highlighted, later ones rest.
const STEP_ORDER = ["choose", "check", "confirm", "done"];

function setStep(step) {
  const activeIndex = STEP_ORDER.indexOf(step);
  document.querySelectorAll("#payStepper .step").forEach((el) => {
    const index = STEP_ORDER.indexOf(el.dataset.step);
    el.classList.toggle("done", index < activeIndex);
    el.classList.toggle("active", index === activeIndex);
  });
}

function newIdempotencyKey() {
    state.idempotencyKey =
        globalThis.crypto && typeof globalThis.crypto.randomUUID === "function"
            ? globalThis.crypto.randomUUID()
            : `pay-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return state.idempotencyKey;
}

// Loads billers with their services and renders clickable biller cards.
async function loadBillers() {
    const box = $("billersList");
    try {
        const billers = await apiRequest("/billers");
        if (!billers.length) {
            box.innerHTML = `<span class="muted">No active billers yet.</span>`;
            return;
        }

        const withServices = await Promise.all(
            billers.map(async (biller) => {
                try {
                    const services = await apiRequest(`/billers/${biller.billerId}/services`);
                    return { ...biller, services };
                } catch {
                    return { ...biller, services: [] };
                }
            })
        );

        for (const biller of withServices) {
            for (const service of biller.services || []) {
                state.servicesById.set(service.serviceId, { ...service, billerCode: biller.billerCode, billerName: biller.name });
            }
        }

        box.classList.remove("chip-row");
        box.classList.add("biller-grid");
        box.innerHTML = withServices
            .flatMap((biller) =>
                (biller.services || []).map(
                    (service) => `
                    <button type="button" class="biller-card" data-service-id="${escapeHtml(service.serviceId)}">
                      <strong>${escapeHtml(biller.name)}</strong>
                      <span>${escapeHtml(service.name)}</span>
                      <small>${escapeHtml(biller.billerCode)} · ${(service.inputFields || []).map((f) => escapeHtml(f.fieldName)).join(", ") || "no fields"}</small>
                    </button>`
                )
            )
            .join("") || `<span class="muted">No services available.</span>`;

        box.querySelectorAll("[data-service-id]").forEach((card) => {
            card.addEventListener("click", () => selectService(card.dataset.serviceId));
        });
    } catch (error) {
        box.innerHTML = `<span class="muted">Billers unavailable (${escapeHtml(error.message)}).</span>`;
    }
}

// Selects a service: highlights its card and renders its required fields.
function selectService(serviceId) {
    state.selectedServiceId = serviceId;
    state.inquiry = null;
    $("quotePanel").classList.add("hidden");
    hidePaymentResult();
    $("paymentTimelineWrap").hidden = true;

    document.querySelectorAll(".biller-card").forEach((card) => {
        card.classList.toggle("selected", card.dataset.serviceId === serviceId);
    });

    const service = state.servicesById.get(serviceId);
    if (!service) return;

    $("inquiryTitle").textContent = `${service.billerName} — ${service.name}`;
    $("inquiryHint").textContent = "Enter the details below, or tap a demo value. Then check the amount and fee.";
    $("inquiryButton").disabled = false;
    setStep("check");

    const isTopUp = service.category === "MOBILE_TOP_UP";
    $("amountField").hidden = !isTopUp;

    const fieldsBox = $("dynamicFields");
    fieldsBox.innerHTML = (service.inputFields || [])
        .map((field) => {
            const demos = (DEMO_VALUES[service.billerCode] || {})[field.fieldKey] || [];
            const chips = demos
                .map((demo) => `<button type="button" class="demo-chip secondary" data-field="${escapeHtml(field.fieldKey)}" data-value="${escapeHtml(demo.value)}">${escapeHtml(demo.label)}</button>`)
                .join("");
            return `
                <label>${escapeHtml(field.fieldName)}${field.isRequired ? " *" : ""}
                  <input data-field-key="${escapeHtml(field.fieldKey)}" placeholder="${escapeHtml(field.fieldName)}">
                </label>
                ${chips ? `<div class="demo-chips" aria-label="Demo values">${chips}</div>` : ""}`;
        })
        .join("");

    fieldsBox.querySelectorAll(".demo-chip").forEach((chip) => {
        chip.addEventListener("click", () => {
            const input = fieldsBox.querySelector(`[data-field-key="${chip.dataset.field}"]`);
            if (input) input.value = chip.dataset.value;
        });
    });
}

// Collects the currently rendered dynamic inquiry inputs by field key.
function collectInquiryInput() {
    const input = {};
    document.querySelectorAll("[data-field-key]").forEach((el) => {
        const value = el.value.trim();
        if (value) input[el.dataset.fieldKey] = value;
    });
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
        ${payment.failureReason && status !== "COMPLETED" && status !== "UNKNOWN" ? `<br>Reason: ${escapeHtml(payment.failureReason)}` : ""}
        ${status === "UNKNOWN" ? `<br>Your payment is being processed. Money stays held while we confirm with the biller.` : ""}`;
    box.classList.remove("hidden");
}

// Loads and renders the live status timeline for a payment reference.
async function showTimeline(paymentReference) {
    $("paymentTimelineWrap").hidden = false;
    $("paymentTimeline").innerHTML = `<p class="muted">Loading status timeline…</p>`;
    try {
        await loadPaymentTrace(apiRequest, paymentReference, $("paymentTimeline"));
    } catch (error) {
        $("paymentTimeline").innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

function stopPolling() {
    if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
    }
}

// Polls while the payment is non-final; each tick re-renders the timeline
// (completed steps turn green, the current step pulses).
function startPolling(paymentReference) {
    stopPolling();
    let tries = 0;
    state.pollTimer = setInterval(async () => {
        tries += 1;
        try {
            const payment = await apiRequest(`/payments/${encodeURIComponent(paymentReference)}`);
            showPaymentResult(payment);
            await showTimeline(paymentReference);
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
        if (!state.selectedServiceId) {
            setError($("inquiryError"), "Choose a biller first.");
            return;
        }

        const account = getAccount();
        const customerAccountId =
            account?.role === "AGENT" ? state.customer?.accountId : null;

        if (account?.role === "AGENT" && !customerAccountId) {
            setError($("inquiryError"), "Find the customer by phone number first — agents pay on behalf of a customer.");
            $("payCustomerPhone").focus();
            return;
        }

        const amountEGP = $("inquiryAmount").value.trim();
        const result = await apiRequest("/inquiries", {
            method: "POST",
            body: {
                serviceId: state.selectedServiceId,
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
        $("paymentTimelineWrap").hidden = true;
        setStep("confirm");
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
        setStep(["COMPLETED"].includes(String(payment.status).toUpperCase()) ? "done" : "confirm");
        await showTimeline(payment.paymentReference);
        if (["UNKNOWN", "INITIATED", "FUNDS_HELD", "SENT_TO_BILLER"].includes(String(payment.status).toUpperCase())) {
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
    $("paymentTimelineWrap").hidden = true;
    setStep("check");
}

// ---------------------------------------------------------------------------
// Agent customer lookup: phone number -> customer, never a UUID
// ---------------------------------------------------------------------------

function initialsOf(fullName) {
    return String(fullName || "?")
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part.charAt(0).toUpperCase())
        .join("") || "?";
}

function clearResolvedCustomer() {
    state.customer = null;
    const box = $("resolvedCustomer");
    if (box) {
        box.hidden = true;
        box.innerHTML = "";
    }
}

// The not-customer case gets a real dialog; browsers without <dialog>
// fall back to the plain alert.
function showCustomerNotFound(phone, message) {
    const text = message || `The phone number ${phone} does not belong to a PayLink customer account.`;
    const dialog = $("customerNotFoundDialog");
    $("customerNotFoundText").textContent = text;
    if (dialog && typeof dialog.showModal === "function") {
        dialog.showModal();
    } else {
        window.alert(text);
    }
}

function renderResolvedCustomer(customer) {
    const box = $("resolvedCustomer");
    box.innerHTML = `
        <div class="resolved-card">
          <span class="avatar" aria-hidden="true">${escapeHtml(initialsOf(customer.fullName))}</span>
          <div class="resolved-meta">
            <strong>${escapeHtml(customer.fullName)}</strong>
            <small>${escapeHtml(customer.phone)} · ${escapeHtml(customer.role)}</small>
            <small class="muted">Account ${escapeHtml(customer.accountId)}</small>
          </div>
          <div class="resolved-chips">
            ${statusChip(customer.accountStatus)}
            ${customer.verificationLevel ? `<span class="status-chip">${escapeHtml(customer.verificationLevel)}</span>` : ""}
          </div>
        </div>`;
    box.hidden = false;
}

async function findCustomer() {
    const phone = $("payCustomerPhone").value.trim();
    setError($("customerLookupError"), "");
    if (!phone) {
        setError($("customerLookupError"), "Enter the customer's phone number first.");
        $("payCustomerPhone").focus();
        return;
    }

    const button = $("findCustomerButton");
    button.disabled = true;
    try {
        const customer = await apiRequest(`/customers/by-phone/${encodeURIComponent(phone)}`);
        state.customer = customer;
        renderResolvedCustomer(customer);
    } catch (error) {
        clearResolvedCustomer();
        showCustomerNotFound(
            phone,
            error.code === "CUSTOMER_NOT_FOUND"
                ? `The phone number ${phone} does not belong to a PayLink customer account.`
                : error.message
        );
    } finally {
        button.disabled = false;
    }
}

if (initHeader("pay")) {
    if (getAccount()?.role === "AGENT") {
        $("agentCustomerPanel").hidden = false;
        $("findCustomerButton").addEventListener("click", findCustomer);
        $("payCustomerPhone").addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                findCustomer();
            }
        });
        // Any edit invalidates the resolved customer: never pay for a
        // stale account after the phone changed.
        $("payCustomerPhone").addEventListener("input", () => {
            clearResolvedCustomer();
            setError($("customerLookupError"), "");
        });
    }
    newIdempotencyKey();
    $("inquiryForm").addEventListener("submit", handleInquiry);
    $("payButton").addEventListener("click", handlePay);
    $("newPaymentButton").addEventListener("click", handleNewAttempt);
    loadBillers();
}
