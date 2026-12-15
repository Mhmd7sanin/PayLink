const { createCatalogRouter } = require("./routes");
const billersService = require("./billers/billers.service");
const servicesService = require("./services/services.service");

// Public module surface: other modules import from here only.
// Admin-only read functions (listAllBillers, listAllServicesForBiller,
// getServiceForAdmin) stay private to Catalog and are not exported.
module.exports = {
    createCatalogRouter,
    listBillers: billersService.listBillers,
    createBiller: billersService.createBiller,
    updateBiller: billersService.updateBiller,
    disableBiller: billersService.disableBiller,
    listServices: servicesService.listServices,
    getService: servicesService.getService,
    createService: servicesService.createService,
    updateService: servicesService.updateService
};
