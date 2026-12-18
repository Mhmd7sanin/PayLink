const { createInquiry } = require("./inquiry/inquiry.service");
const { payBill } = require("./pay/pay.service");
const {
    handleBillerResult,
    queryUnknownPayment,
    retryUnknownPayments,
    UNKNOWN_RETRY_DELAYS_MINUTES
} = require("./lifecycle/results");
const { getPaymentByReference, getPaymentHistory, getPaymentAudit, listPaymentsByCustomer, listMyPayments } = require("./queries/queries.service");
const { listPayableServices } = require("./queries/payable-services.service");

// Facade: re-exports the split services so existing imports keep working.
// Implementation lives in inquiry/ · pay/ · lifecycle/ · queries/ · shared.js.
module.exports = {
    createInquiry,
    payBill,
    handleBillerResult,
    queryUnknownPayment,
    retryUnknownPayments,
    getPaymentByReference,
    getPaymentHistory,
    getPaymentAudit,
    listPayableServices,
    listPaymentsByCustomer,
    listMyPayments,
    UNKNOWN_RETRY_DELAYS_MINUTES
};
