const catalog = require("../../catalog");
const fees = require("../../fees");

// Lists the services a customer can actually pay right now, so the Pay page
// never offers a service that would fail later:
//   - the biller and service are active in the catalog,
//   - an integration adapter is deployed for the biller code (hard case #8),
//   - the service has an active fee rule effective now.
// Shape matches what the page needs to render its cards and input fields.
async function listPayableServices(deps = {}) {
    const { getAdapter } = require("../../integrations");
    const billers = await catalog.listBillers();
    const payable = [];

    for (const biller of billers) {
        const billerId = biller.biller_id || biller.billerId;
        const billerCode = biller.biller_code || biller.billerCode;

        // No adapter deployed: the biller cannot be paid, whatever the rows say.
        const hasAdapter = Boolean(deps.adapters && deps.adapters[billerCode]);
        if (!hasAdapter) {
            try {
                getAdapter(billerCode);
            } catch {
                continue;
            }
        }

        const services = await catalog.listServices(billerId).catch(() => []);
        for (const service of services) {
            const serviceId = service.service_id || service.serviceId;
            if (!(await fees.hasEffectiveFeeRule(serviceId))) continue;

            payable.push({
                serviceId,
                billerId,
                billerCode,
                billerName: biller.name,
                serviceName: service.name,
                category: service.category,
                inputFields: service.inputFields || []
            });
        }
    }

    return payable;
}

module.exports = { listPayableServices };
