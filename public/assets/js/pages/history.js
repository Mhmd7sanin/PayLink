import { apiRequest } from "../api.js";
import { $, loadPaymentTrace, setError } from "../ui.js";
import { initHeader } from "../header.js";

async function handleSearch(event) {
    event.preventDefault();
    setError($("historyError"), "");
    const reference = $("paymentReferenceInput").value.trim();
    if (!reference) return;
    try {
        await loadPaymentTrace(apiRequest, reference, $("paymentTimeline"));
    } catch (error) {
        setError($("historyError"), error.message);
        $("paymentTimeline").innerHTML = "";
    }
}

if (initHeader("history")) {
    $("paymentSearchForm").addEventListener("submit", handleSearch);

    // Arriving from the global header search: ?reference=PAY-...
    const reference = new URLSearchParams(window.location.search).get("reference");
    if (reference) {
        $("paymentReferenceInput").value = reference;
        handleSearch(new Event("submit"));
    }
}
