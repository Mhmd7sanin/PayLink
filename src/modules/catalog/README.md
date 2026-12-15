# Biller Catalog module

**Responsibility:** billers, services, required input fields, active/disabled state. Admin-managed configuration that the rest of the system reads.

**Owns tables:** `biller`, `service`, `service_input_field`.

**Public interface:** `listBillers`, `listServices`, `getService`, `createBiller`, `updateBiller`, `disableBiller`, `createService`, `updateService` (contracts §2). Public reads return ACTIVE records only and take no HTTP role; ADMIN-only reads (including DISABLED records) are Catalog-private and not exported. All writes are ADMIN-only and audited.

**Key rules:** customers only ever see ACTIVE billers/services; a service’s input fields define what inquiries/payments must provide (e.g. `meter_number`, `phone_number`); disabling is a status change, never a delete (history must survive).

**API:** `GET /billers` (biller data only, no nested services), `GET /billers/:billerId/services` (services with `inputFields`; unknown biller 404, no services `[]`), `GET /services/:serviceId` (see `docs/openapi.yaml`). All GETs require a Bearer token; ADMIN sees DISABLED records, other roles see ACTIVE only.

**Internal structure:** `billers/billers.repository.js` + `billers/billers.service.js` · `services/services.repository.js` + `services/services.service.js` · `dto.js` · `routes.js` · `index.js` (public exports only).

**Tests:** integration CRUD + disable behaviour; hard case #8 uses this module’s data (new biller needs only catalog rows + a new adapter).
