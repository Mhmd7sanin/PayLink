const express = require("express");
const billersService = require("./billers/billers.service");
const servicesService = require("./services/services.service");
const { requireAuth } = require("../accounts");

// Wraps an async handler so rejected promises reach the error middleware.
function route(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res);
        } catch (error) {
            next(error);
        }
    };
}

// Builds the catalog router (biller/service read and biller write endpoints).
// Reads require a valid Bearer token; ADMIN additionally sees DISABLED
// records through the Catalog-private read functions.
function createCatalogRouter() {
    const router = express.Router();

    // GET /billers — lists billers (ACTIVE only, or all for ADMIN).
    router.get(
        "/billers",
        requireAuth(),
        route(async (req, res) => {
            const billers = req.auth.role === "ADMIN"
                ? await billersService.listAllBillers()
                : await billersService.listBillers();
            res.json(billers);
        })
    );

    // GET /billers/:billerId/services — lists one biller's services with inputFields.
    router.get(
        "/billers/:billerId/services",
        requireAuth(),
        route(async (req, res) => {
            const services = req.auth.role === "ADMIN"
                ? await servicesService.listAllServicesForBiller(req.params.billerId)
                : await servicesService.listServices(req.params.billerId);
            res.json(services);
        })
    );

    // POST /billers — ADMIN only: creates a biller (audited).
    router.post(
        "/billers",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            const created = await billersService.createBiller(req.auth.accountId, req.body || {});
            res.status(201).json(created);
        })
    );

    // PATCH /billers/:billerId — ADMIN only: edits name/status (audited).
    router.patch(
        "/billers/:billerId",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            const updated = await billersService.updateBiller(req.auth.accountId, req.params.billerId, req.body || {});
            res.json(updated);
        })
    );

    // POST /billers/:billerId/disable — ADMIN only: disables via status (audited, never deletes).
    router.post(
        "/billers/:billerId/disable",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            const disabled = await billersService.disableBiller(req.auth.accountId, req.params.billerId);
            res.json(disabled);
        })
    );

    // POST /services — ADMIN only: creates a service with its inputFields (audited, atomic).
    router.post(
        "/services",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            const created = await servicesService.createService(req.auth.accountId, req.body || {});
            res.status(201).json(created);
        })
    );

    // GET /services/:serviceId — one service with its inputFields.
    router.get(
        "/services/:serviceId",
        requireAuth(),
        route(async (req, res) => {
            const service = req.auth.role === "ADMIN"
                ? await servicesService.getServiceForAdmin(req.params.serviceId)
                : await servicesService.getService(req.params.serviceId);
            res.json(service);
        })
    );

    // PATCH /services/:serviceId — ADMIN only: edits name/category/status/description (audited).
    // inputFields are not editable through PATCH in this version.
    router.patch(
        "/services/:serviceId",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            const updated = await servicesService.updateService(req.auth.accountId, req.params.serviceId, req.body || {});
            res.json(updated);
        })
    );

    return router;
}

module.exports = { createCatalogRouter };
